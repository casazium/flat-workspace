import type { SlackContent } from "@workspace/notify";
import { testDatabase } from "@workspace/db/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { memoryTransport } from "../mail.ts";
import { deliver, GIVE_UP_AFTER, startDelivery } from "../notification-delivery.ts";
import { sendNotificationMail } from "../notification-mail.ts";
import { setElsewhere } from "../upload/notifications.ts";
import { SlackError, type SlackApi } from "./api.ts";
import { sealToken } from "./install.ts";
import { slackChannel } from "./messages.ts";

/**
 * Direct messages in Slack about what went unread (M5 PR 5; decision 0069). The waiting, leases and access checks are
 * the shared runner's, tested through email in notification-mail.test.ts; these are Slack's own rules.
 */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());
const key = randomBytes(32);

type Sent = { token: string; to: string; message: SlackContent };
/** A Slack where everyone has the address `<user>@example.test` and is `U:<user>`, but for those in `missing`. */
function fakeSlack({ missing = [] as string[], find, send }: { missing?: string[]; find?: (email: string) => unknown; send?: (to: string, token: string) => unknown } = {}) {
  const sent: Sent[] = [];
  const looked: string[] = [];
  const api = {
    findUser: async (_token: string, email: string) => {
      looked.push(email);
      const error = find?.(email);
      if (error !== undefined) throw error;
      const user = email.split("@")[0]!;
      return missing.includes(user) ? null : `U:${user}`;
    },
    send: async (token: string, to: string, message: SlackContent) => {
      const error = send?.(to, token);
      if (error !== undefined) throw error;
      sent.push({ token, to, message });
    },
  } as unknown as SlackApi;
  return { api, sent, looked };
}

let n = 0;
let [ws, page, ann, ben, cy] = ["", "", "", "", ""];
async function person(name: string): Promise<string> {
  const user = `${name.toLowerCase()}_${n}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true) ON CONFLICT DO NOTHING`, [user, name]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name", [user, name]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws, user]);
  return user;
}
async function workspace(name: string, { slack = true, token = "xoxb-1", team = "T1", since = "2 days" } = {}) {
  ws = `w_${++n}`;
  page = `p_${n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [ws, name]);
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ($1, $2, 'a', 'Roadmap')", [page, ws]);
  if (slack) await pool.query("INSERT INTO app.slack_install (workspace_id, team_id, team_name, token, connected_at) VALUES ($1, $2, 'Acme', $3, now() - $4::interval)", [ws, team, sealToken(key, ws, token), since]);
  return ws;
}
const tell = async (user: string, minutes = 11, excerpt = "Hello", on = { ws, page }) =>
  (await pool.query<{ id: string }>("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, actor_id, excerpt, told_at) VALUES ($1, $2, $3, 'mention', 'b1', $4, $5, now() - make_interval(secs => $6)) RETURNING id", [user, on.ws, on.page, ann, excerpt, minutes * 60])).rows[0]!.id;
const logged: string[] = [];
const run = (api: SlackApi, log = (m: string) => void logged.push(m)) => deliver({ pool, publicUrl: "https://app.test", log }, slackChannel({ pool, api, key }));
const install = async (workspaceId = ws) =>
  (await pool.query<{ broken: boolean; hold: number | null; slack_team: string | null }>("SELECT i.broken_at IS NOT NULL AS broken, round(extract(epoch FROM i.hold_until - now()))::int AS hold, w.slack_team FROM app.slack_install i JOIN app.workspace w ON w.id = i.workspace_id WHERE i.workspace_id = $1", [workspaceId])).rows[0];
const state = async (user: string) => (await pool.query<{ failures: number; wait: number | null }>("SELECT failures, round(extract(epoch FROM retry_at - now()))::int AS wait FROM app.notification_slack WHERE user_id = $1 AND workspace_id = $2", [user, ws])).rows[0];

beforeEach(async () => {
  logged.length = 0;
  await pool.query("DELETE FROM app.notification");
  await workspace("Studio");
  [ann, ben, cy] = [await person("Ann"), await person("Ben"), await person("Cy")];
});

describe("positive", () => {
  it("messages the person with their address in Slack, once, with a link to the place", async () => {
    await tell(ben, 11, "Please look");
    const slack = fakeSlack();
    expect(await run(slack.api)).toEqual({ sent: 1, failed: 0 });
    expect(slack.looked).toEqual([`${ben}@example.test`]);
    expect(slack.sent).toHaveLength(1);
    expect(slack.sent[0]).toMatchObject({ token: "xoxb-1", to: `U:${ben}`, message: { text: "Ann mentioned you on Roadmap" } });
    const body = JSON.stringify(slack.sent[0]!.message.blocks);
    expect(body).toContain("Please look");
    expect(body).toContain(`https://app.test/p/${page}?w=${ws}#block=b1`);
    expect(body).toContain(`https://app.test/inbox?w=${ws}`);
    expect(await run(slack.api)).toEqual({ sent: 0, failed: 0 });
  });

  it("is beside email, each with its own record and its own switch", async () => {
    await tell(ben);
    await tell(cy);
    await setElsewhere(pool, "slack", ben, ws, false);
    await setElsewhere(pool, "email", cy, ws, false);
    const slack = fakeSlack();
    const mail = memoryTransport();
    await sendNotificationMail({ pool, mail, publicUrl: "https://app.test", secret: "s" });
    await run(slack.api);
    expect(mail.sent.map((m) => m.to)).toEqual([`${ben}@example.test`]);
    expect(slack.sent.map((m) => m.to)).toEqual([`U:${cy}`]);
  });

  it("uses each workspace's own token", async () => {
    const first = { ws, page };
    await workspace("Lab", { token: "xoxb-2", team: "T2" });
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws, ben]);
    await tell(ben, 12);
    await tell(ben, 11, "x", first);
    const slack = fakeSlack();
    await run(slack.api);
    expect(slack.sent.map((m) => m.token)).toEqual(["xoxb-2", "xoxb-1"]);
  });

  it("starts from now when someone turns it on again", async () => {
    await setElsewhere(pool, "slack", ben, ws, false);
    await tell(ben, 30, "while off");
    await setElsewhere(pool, "slack", ben, ws, true);
    const slack = fakeSlack();
    expect(await run(slack.api)).toEqual({ sent: 0, failed: 0 });
    expect(slack.looked).toEqual([]);
  });
});

describe("negative", () => {
  it("looks nobody up where Slack isn't connected, or the connection is broken", async () => {
    await tell(ben);
    await pool.query("UPDATE app.slack_install SET broken_at = now() WHERE workspace_id = $1", [ws]);
    await workspace("Lab", { slack: false });
    await tell(await person("Dee"));
    const slack = fakeSlack();
    expect(await run(slack.api)).toEqual({ sent: 0, failed: 0 });
    expect(slack.looked).toEqual([]);
    // Nor is it written down that they were told.
    expect((await pool.query("SELECT 1 FROM app.notification_slack WHERE user_id = $1", [ben])).rowCount).toBe(0);
  });

  it("sends nothing told before Slack was connected, alone or along with something newer", async () => {
    await pool.query("UPDATE app.slack_install SET connected_at = now() - interval '20 minutes' WHERE workspace_id = $1", [ws]);
    await tell(ben, 30, "before");
    const slack = fakeSlack();
    expect((await run(slack.api)).sent).toBe(0);
    await tell(ben, 11, "after");
    expect((await run(slack.api)).sent).toBe(1);
    expect(JSON.stringify(slack.sent)).toContain("after");
    expect(JSON.stringify(slack.sent)).not.toContain("before");
  });

  it("passes over someone who isn't in that Slack, with no failure and no second look", async () => {
    await tell(ben, 12);
    await tell(cy);
    const slack = fakeSlack({ missing: [ben] });
    expect(await run(slack.api)).toEqual({ sent: 1, failed: 0 });
    await run(slack.api);
    expect(slack.looked).toEqual([`${ben}@example.test`, `${cy}@example.test`]);
    expect(await state(ben)).toEqual({ failures: 0, wait: null });
    expect(logged).toEqual([]);
  });

  it.each(["token_revoked", "account_inactive", "invalid_auth", "missing_scope"])("stops using a token Slack answers %s to, tells the app, and bothers Slack no more", async (code) => {
    await tell(ben, 12);
    await tell(cy);
    const slack = fakeSlack({ find: () => new SlackError(code) });
    expect(await run(slack.api)).toEqual({ sent: 0, failed: 1 });
    expect(slack.looked).toHaveLength(1);
    expect(await install()).toEqual({ broken: true, hold: null, slack_team: null });
    expect(logged).toEqual([`Slack message for ${ben} dropped: Slack answered ${code}; ${ws} must connect Slack again`]);
  });

  it("treats a token that no longer opens as broken, without sending it anywhere", async () => {
    await tell(ben);
    const slack = fakeSlack();
    await deliver({ pool, publicUrl: "", log: (m) => void logged.push(m) }, slackChannel({ pool, api: slack.api, key: randomBytes(32) }));
    expect(slack.looked).toEqual([]);
    expect((await install())!.broken).toBe(true);
    expect(logged[0]).toContain("SLACK_TOKEN_KEY");
  });

  it("drops a message Slack won't take for that person, and goes on to the next", async () => {
    await tell(ben, 12);
    await tell(cy);
    const slack = fakeSlack({ send: (to) => (to === `U:${ben}` ? new SlackError("channel_not_found") : undefined) });
    expect(await run(slack.api)).toEqual({ sent: 1, failed: 1 });
    expect(await state(ben)).toEqual({ failures: 0, wait: null });
    expect((await install())!.broken).toBe(false);
  });

  it("tries any other failure again later, and takes three in a row for Slack being down", async () => {
    const people = [ben, cy, await person("Dee"), await person("Eve")];
    for (const p of people) await tell(p);
    let i = 0;
    const slack = fakeSlack({ find: () => [new SlackError("internal_error"), new TypeError("fetch failed"), "odd"][i++] });
    expect(await run(slack.api)).toEqual({ sent: 0, failed: GIVE_UP_AFTER });
    expect((await pool.query("SELECT failures FROM app.notification_slack WHERE workspace_id = $1", [ws])).rows).toEqual(Array.from({ length: GIVE_UP_AFTER }, () => ({ failures: 1 })));
    expect((await install())!.broken).toBe(false);
    expect(logged.map((m) => m.split(": ").at(-1)).sort()).toEqual(["Slack answered internal_error", "TypeError", "unknown error"]);
    expect(logged.join()).not.toContain("@");
  });
});

describe("edge cases", () => {
  it("waits as long as Slack asks for everyone in that workspace, and goes on with the others", async () => {
    await tell(ben, 20);
    await tell(cy, 19);
    const slow = ws;
    await workspace("Lab", { token: "xoxb-2", team: "T2" });
    await tell(await person("Dee"));
    const slack = fakeSlack({ send: (_to, token) => (token === "xoxb-1" ? new SlackError("ratelimited", 30) : undefined) });
    expect(await run(slack.api)).toEqual({ sent: 1, failed: 1 });
    expect(await install(slow)).toEqual({ broken: false, hold: 30, slack_team: "Acme" });
    ws = slow;
    // A wait isn't a failure: the next try is as soon as it's over, and nothing was passed over.
    expect(await state(ben)).toEqual({ failures: 0, wait: 30 });
    expect(await state(cy)).toBeUndefined();
    await pool.query("UPDATE app.slack_install SET hold_until = now()");
    await pool.query("UPDATE app.notification_slack SET retry_at = now()");
    const after = fakeSlack();
    expect((await run(after.api)).sent).toBe(2);
  });

  it("doesn't count waits toward Slack being down", async () => {
    for (let i = 0; i < GIVE_UP_AFTER + 1; i++) {
      await workspace(`W${i}`, { team: `T${i}` });
      await tell(await person("Dee"));
    }
    const slack = fakeSlack({ find: () => new SlackError("ratelimited", 5) });
    expect((await run(slack.api)).failed).toBe(GIVE_UP_AFTER + 1);
  });

  it("leaves alone a connection made again while the old token was failing", async () => {
    await tell(ben);
    const again = sealToken(key, ws, "xoxb-new");
    const slack = fakeSlack();
    const racing = { ...slack.api, findUser: async () => (await pool.query("UPDATE app.slack_install SET token = $2 WHERE workspace_id = $1", [ws, again]), Promise.reject(new SlackError("token_revoked"))) } as unknown as SlackApi;
    await run(racing);
    expect(await install()).toMatchObject({ broken: false, slack_team: "Acme" });
  });

  it("sends nothing when Slack is disconnected between finding someone and writing to them", async () => {
    await tell(ben);
    const slack = fakeSlack();
    const channel = slackChannel({ pool, api: slack.api, key });
    const due = { userId: ben, workspaceId: ws, email: "x@example.test", workspace: "Studio", items: [], total: 1, inboxUrl: "" };
    await pool.query("DELETE FROM app.slack_install WHERE workspace_id = $1", [ws]);
    expect(await channel.send(due)).toBe(false);
    expect(slack.looked).toEqual([]);
  });

  it("finds the person again by the address they have now", async () => {
    await tell(ben);
    await pool.query(`UPDATE auth."user" SET email = 'new-' || email WHERE id = $1`, [ben]);
    const slack = fakeSlack();
    await run(slack.api);
    expect(slack.looked).toEqual([`new-${ben}@example.test`]);
  });

  it("runs on a timer beside email's", async () => {
    await tell(ben);
    const slack = fakeSlack();
    const sender = startDelivery({ pool, publicUrl: "" }, slackChannel({ pool, api: slack.api, key }), 5);
    await expect.poll(() => slack.sent.length).toBe(1);
    await sender.stop();
  });
});
