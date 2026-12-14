import type { Role } from "@workspace/access";
import { MAX_EMAIL_ITEMS } from "@workspace/notify";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { INACTIVE_RECIPIENT, MailError, memoryTransport, type Message, type Transport } from "./mail.ts";
import { DELIVER_AFTER_MIN, DELIVER_WITHIN_H, GIVE_UP_AFTER, LEASE_S, MAX_RETRY_MIN } from "./notification-delivery.ts";
import { sendNotificationMail, startNotificationMail } from "./notification-mail.ts";
import { setEmail } from "./upload/notifications.ts";

/**
 * Email about what went unread (M5 PR 3; decision 0067). Time is moved by writing when people were told: the server
 * compares it with the database's clock.
 */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const URL_ = "https://app.test";
let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
let ws: string;
let page: string;
let [ann, ben, gus, gia] = ["", "", "", ""];

async function person(role: Role, name: string, verified = true): Promise<string> {
  const user = id(name.toLowerCase());
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', $3)`, [user, name, verified]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name", [user, name]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}
async function newPage(title = "Roadmap"): Promise<string> {
  const made = id("p");
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ($1, $2, 'a', $3)", [made, ws, title]);
  return made;
}
const share = (user: string, to: string) =>
  pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ($1 || ':' || $2, $1, $2, $3, 'view', 'T', 'a')", [user, to, ws]);
/** Tells someone of a mention `minutes` ago. */
async function tell(user: string, minutes: number, { excerpt = "Hello", on = page, actor = ann, block = "b 1" as string | null } = {}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, actor_id, excerpt, told_at) VALUES ($1, $2, $3, 'mention', $7, $4, $5, now() - make_interval(secs => $6)) RETURNING id",
    [user, ws, on, actor, excerpt, minutes * 60, block],
  );
  return rows[0]!.id;
}
const read = (which: string) => pool.query("UPDATE app.notification SET read_at = now() WHERE id = $1", [which]);
/** The notifications of everyone, told `minutes` earlier than they were; and what was sent, as if then. */
const pass = async (minutes: number) => {
  await pool.query("UPDATE app.notification SET told_at = told_at - make_interval(mins => $1)", [minutes]);
  await pool.query("UPDATE app.notification_email SET sent_until = sent_until - make_interval(mins => $1), retry_at = retry_at - make_interval(mins => $1)", [minutes]);
};
const run = (mail: Transport = memoryTransport(), log?: (m: string) => void) => sendNotificationMail({ pool, mail, publicUrl: URL_, secret: "s", ...(log === undefined ? {} : { log }) });
const failing = (error: unknown): Transport & { tried: string[] } => {
  const tried: string[] = [];
  return { tried, send: async (m: Message) => (tried.push(m.to), Promise.reject(error)) };
};
const at = (user: string) => `${user}@example.test`;
/** `wait`: until it's tried again, in seconds, rounded up to 5: the read comes a moment after the write it looks at. */
const state = async (user: string) => (await pool.query<{ failures: number; wait: number | null }>("SELECT failures, (ceil(extract(epoch FROM retry_at - now()) / 5) * 5)::int AS wait FROM app.notification_email WHERE user_id = $1", [user])).rows[0];

beforeEach(async () => {
  await pool.query("DELETE FROM app.notification");
  ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Studio')", [ws]);
  [ann, ben, gus, gia] = [await person("owner", "Ann"), await person("member", "Ben"), await person("guest", "Gus"), await person("guest", "Gia")];
  page = await newPage();
});

describe("positive", () => {
  it("emails what is unread after ten minutes, once, with its link and a one-click way to stop", async () => {
    await tell(ben, DELIVER_AFTER_MIN + 1, { excerpt: "Please look" });
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 1, failed: 0 });
    expect(mail.sent).toHaveLength(1);
    const [sent] = mail.sent;
    expect(sent).toMatchObject({ to: at(ben), subject: "Ann mentioned you on Roadmap" });
    expect(sent!.text).toContain("Please look");
    expect(sent!.text).toContain(`${URL_}/p/${page}?w=${ws}#block=b%201`);
    expect(sent!.html).toContain("Please look");
    const stop = /^<(https:\/\/app\.test\/api\/email\/unsubscribe\?t=[\w.-]+)>$/.exec(sent!.headers!["List-Unsubscribe"]!)![1]!;
    expect(sent!.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(sent!.text).toContain(stop);
    expect(await run(mail)).toEqual({ sent: 0, failed: 0 });
    await pass(60);
    expect(await run(mail)).toEqual({ sent: 0, failed: 0 });
  });

  it("puts everything unread in one email, newest first, the ones under ten minutes old too, and the next ones in the next", async () => {
    await tell(ben, 11, { excerpt: "first" });
    await tell(ben, 5, { excerpt: "second", on: await newPage("Budget") });
    const mail = memoryTransport();
    await run(mail);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.subject).toBe("2 updates for you in Studio");
    expect(mail.sent[0]!.text.indexOf("second")).toBeLessThan(mail.sent[0]!.text.indexOf("first"));
    await pass(2);
    await tell(ben, 1.5, { excerpt: "third" });
    expect((await run(mail)).sent).toBe(0);
    await pass(9);
    expect((await run(mail)).sent).toBe(1);
    expect(mail.sent[1]!.text).toContain("third");
    expect(mail.sent[1]!.text).not.toContain("second");
  });

  it("sends each person theirs, whoever has waited longest first, and one a workspace", async () => {
    await tell(ann, 12, { actor: ben });
    await tell(ben, 20);
    const first = ws;
    ws = id("w");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Other')", [ws]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws, ben]);
    await tell(ben, 15, { on: await newPage("Elsewhere"), actor: gus });
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 3, failed: 0 });
    expect(mail.sent.map((m) => [m.to, m.subject])).toEqual([[at(ben), "Ann mentioned you on Roadmap"], [at(ben), "Someone mentioned you on Elsewhere"], [at(ann), "Ben mentioned you on Roadmap"]]);
    expect(mail.sent[0]!.text).toContain(`?w=${first}`);
  });

  it("links a comment's to its thread, and a page's with no block to the page", async () => {
    await pool.query("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) VALUES ($1, $2, $3, 'workspace', 'b')", [`t_${page}`, page, ws]);
    await pool.query("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, body) VALUES ($1, $1, $2, $3, 'workspace', $4)", [`t_${page}`, page, ws, JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] })]);
    await pool.query("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, thread_id, comment_id, block_id, actor_id, excerpt, told_at) VALUES ($1, $2, $3, 'reply', $4, $4, 'b', $5, 'x', now() - interval '11 minutes')", [ben, ws, page, `t_${page}`, ann]);
    await tell(ben, 11, { block: null });
    const mail = memoryTransport();
    await run(mail);
    expect(mail.sent[0]!.text).toContain(`/p/${page}?w=${ws}#thread=t_${page}\n`);
    expect(mail.sent[0]!.text).toContain(`/p/${page}?w=${ws}\n`);
  });

  it("looks on a timer, and waits for the email being sent when it stops", async () => {
    await tell(ben, 11);
    let release = () => {};
    const started = vi.fn();
    const sent: string[] = [];
    const mail: Transport = { send: (m) => (started(), new Promise<void>((resolve) => (release = resolve)).then(() => void sent.push(m.to))) };
    const notifier = startNotificationMail({ pool, mail, publicUrl: URL_, secret: "s" }, 10);
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    await tell(ann, 11, { actor: ben });
    // Looking again while one is being sent doesn't start a second look.
    await new Promise((r) => setTimeout(r, 60));
    expect(started).toHaveBeenCalledTimes(1);
    let ended = false;
    const stopped = notifier.stop().then(() => (ended = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(ended).toBe(false);
    release();
    await stopped;
    expect(sent).toEqual([at(ben)]);
    await new Promise((r) => setTimeout(r, 60));
    expect(started).toHaveBeenCalledTimes(1);
  });
});

describe("negative", () => {
  it("sends nothing for what was read first, is too new, or is told too long ago", async () => {
    await read(await tell(ben, 11));
    await tell(ben, DELIVER_AFTER_MIN - 0.5);
    await tell(ann, DELIVER_WITHIN_H * 60 + 1);
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
    // Nobody was even looked up for an email.
    expect([await state(ann), await state(ben)]).toEqual([undefined, undefined]);
  });

  it("sends nothing for a notice about the workspace's AI, which stays in the inbox (M6 PR 2c)", async () => {
    await pool.query("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, excerpt, told_at) VALUES ($1, $2, NULL, 'ai_limit', '100', now() - interval '11 minutes')", [ann, ws]);
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
    expect(await state(ann)).toBeUndefined();
  });

  it("sends nothing about a page lost before sending, or in the trash", async () => {
    await share(gus, page);
    await tell(gus, 11);
    await tell(ben, 11);
    const gone = await newPage();
    await tell(ann, 11, { on: gone });
    await pool.query("DELETE FROM app.guest_page WHERE user_id = $1", [gus]);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [ben]);
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [gone]);
    const mail = memoryTransport();
    await run(mail);
    expect(mail.sent).toEqual([]);
    expect(await state(ann)).toBeUndefined();
  });

  it("checks access again as it writes, whatever the notifications say", async () => {
    // A guest the page was never shared with: no trigger had anything to delete.
    await tell(gus, 11);
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
  });

  it("sends nothing to someone who turned it off, in that workspace alone, and starts from now when it's on again", async () => {
    await setEmail(pool, ben, ws, false);
    const here = [ws, page];
    ws = id("w");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Other')", [ws]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws, ben]);
    await tell(ben, 11, { on: await newPage("Elsewhere") });
    const other = memoryTransport();
    await run(other);
    expect(other.sent.map((m) => m.to)).toEqual([at(ben)]);
    [ws, page] = here as [string, string];
    await tell(ben, 30, { excerpt: "while off" });
    await tell(ann, 30, { actor: ben });
    const mail = memoryTransport();
    await run(mail);
    expect(mail.sent.map((m) => m.to)).toEqual([at(ann)]);
    await setEmail(pool, ben, ws, true);
    await run(mail);
    expect(mail.sent).toHaveLength(1);
    await pass(20);
    await tell(ben, 11, { excerpt: "since" });
    await run(mail);
    expect(mail.sent[1]!.text).toContain("since");
    expect(mail.sent[1]!.text).not.toContain("while off");
  });

  it("never mails an address nobody has verified", async () => {
    await tell(await person("member", "Una", false), 11);
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
  });

  it("tries a failed email again, waiting longer each time, then sends it once", async () => {
    await tell(ben, 11);
    const logged: string[] = [];
    const down = failing(new MailError("Postmark answered 500: secret-address", 500, null));
    expect(await run(down, (m) => logged.push(m))).toEqual({ sent: 0, failed: 1 });
    expect(await state(ben)).toEqual({ failures: 1, wait: 60 });
    expect(await run(down)).toEqual({ sent: 0, failed: 0 });
    for (const [failures, minutes] of [[2, 2], [3, 4]] as const) {
      await pool.query("UPDATE app.notification_email SET retry_at = now() WHERE user_id = $1", [ben]);
      await run(down);
      expect(await state(ben)).toEqual({ failures, wait: minutes * 60 });
    }
    expect(down.tried).toHaveLength(3);
    expect(logged).toEqual([`notification email for ${ben} failed, to be tried again: Postmark answered 500, code unknown`]);
    await pool.query("UPDATE app.notification_email SET retry_at = now(), failures = 40 WHERE user_id = $1", [ben]);
    await run(down);
    expect(await state(ben)).toEqual({ failures: 41, wait: MAX_RETRY_MIN * 60 });
    await pool.query("UPDATE app.notification_email SET retry_at = now() WHERE user_id = $1", [ben]);
    const mail = memoryTransport();
    expect(await run(mail)).toEqual({ sent: 1, failed: 0 });
    expect(await state(ben)).toEqual({ failures: 0, wait: null });
    expect((await run(mail)).sent).toBe(0);
  });

  it("gives up after a day of failures, leaving it in the inbox", async () => {
    await tell(ben, 11);
    await run(failing(new TypeError("fetch failed")));
    await pass(DELIVER_WITHIN_H * 60);
    const mail = memoryTransport();
    await run(mail);
    expect(mail.sent).toEqual([]);
    expect((await pool.query("SELECT 1 FROM app.notification WHERE user_id = $1 AND read_at IS NULL", [ben])).rowCount).toBe(1);
  });

  it("drops an email to an address that bounces, and goes on to the next person", async () => {
    await tell(ben, 12);
    await tell(ann, 11, { actor: ben });
    const sent: string[] = [];
    const logged: string[] = [];
    const mail: Transport = { send: async (m) => (m.to === at(ben) ? Promise.reject(new MailError("no", 422, INACTIVE_RECIPIENT)) : void sent.push(m.to)) };
    expect(await run(mail, (m) => logged.push(m))).toEqual({ sent: 1, failed: 1 });
    expect(sent).toEqual([at(ann)]);
    expect(await state(ben)).toEqual({ failures: 0, wait: null });
    expect(logged[0]).toContain("dropped");
    expect(logged.join()).not.toContain("@");
  });

  it("stops the run when the mail service is down, rather than try everyone", async () => {
    const people = [ben, ann];
    for (let i = 0; i < GIVE_UP_AFTER; i++) people.push(await person("member", `M${i}`));
    for (const p of people) await tell(p, 11);
    const down = failing("not even an error");
    expect(await run(down)).toEqual({ sent: 0, failed: GIVE_UP_AFTER });
    expect(down.tried).toHaveLength(GIVE_UP_AFTER);
  });

  it("logs a look that fails, and looks again", async () => {
    const logged: string[] = [];
    const broken = { connect: () => {}, query: () => Promise.reject(new Error("database is away")) } as unknown as typeof pool;
    const notifier = startNotificationMail({ pool: broken, mail: memoryTransport(), publicUrl: URL_, secret: "s", log: (m) => logged.push(m) }, 5);
    await vi.waitFor(() => expect(logged.length).toBeGreaterThan(1));
    await notifier.stop();
    expect(logged[0]).toBe("looking for notification email failed: database is away");
  });
});

describe("edge cases", () => {
  it("sends one email when two servers look at once", async () => {
    for (const p of [ann, ben]) await tell(p, 11);
    const sent: string[] = [];
    // Slow enough that every server has looked before the first is done.
    const mail: Transport = { send: async (m) => (sent.push(m.to), void (await new Promise((r) => setTimeout(r, 150)))) };
    await Promise.all(Array.from({ length: 6 }, () => run(mail)));
    expect(sent.sort()).toEqual([at(ann), at(ben)].sort());
  });

  it("leaves an email another server is sending until its lease ends, then takes it over", async () => {
    await tell(ben, 11);
    const hold = (secs: number) => pool.query("INSERT INTO app.notification_email (user_id, workspace_id, retry_at) VALUES ($1, $2, now() + make_interval(secs => $3)) ON CONFLICT (user_id, workspace_id) DO UPDATE SET retry_at = EXCLUDED.retry_at", [ben, ws, secs]);
    await hold(LEASE_S);
    const mail = memoryTransport();
    expect((await run(mail)).sent).toBe(0);
    await hold(-1);
    expect((await run(mail)).sent).toBe(1);
  });

  it("holds a lease while sending, longer than a send may take", async () => {
    await tell(ben, 11);
    let held: Awaited<ReturnType<typeof state>>;
    await run({ send: async () => void (held = await state(ben)) });
    expect(held!.wait).toBe(LEASE_S);
  });

  it("doesn't name one guest to another", async () => {
    await share(gus, page);
    await share(gia, page);
    await tell(gus, 11, { actor: gia });
    await tell(ben, 11, { actor: gia });
    const mail = memoryTransport();
    await run(mail);
    expect(Object.fromEntries(mail.sent.map((m) => [m.to, m.subject]))).toEqual({ [at(gus)]: "Someone mentioned you on Roadmap", [at(ben)]: "Gia mentioned you on Roadmap" });
  });

  it("leaves one told in the last minute for the next email, since others may still be being written", async () => {
    await tell(ben, 11, { excerpt: "old" });
    await tell(ben, 0.5, { excerpt: "fresh" });
    const mail = memoryTransport();
    await run(mail);
    expect(mail.sent[0]!.text).not.toContain("fresh");
    await pass(10);
    await run(mail);
    expect(mail.sent[1]!.text).toContain("fresh");
  });

  it("counts what doesn't fit in the email", async () => {
    for (let i = 0; i < MAX_EMAIL_ITEMS + 5; i++) await tell(ben, 11);
    const mail = memoryTransport();
    expect((await run(mail)).sent).toBe(1);
    expect(mail.sent[0]!.text).toContain("And 5 more in your inbox.");
    expect((await run(mail)).sent).toBe(0);
  });

  it("never emails a notification from before email existed", async () => {
    await tell(ben, 11);
    await pool.query("UPDATE app.notification SET told_at = '-infinity'");
    expect(await run()).toEqual({ sent: 0, failed: 0 });
  });

  it.each([
    ["read", (which: string) => read(which)],
    ["put in the trash", () => pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [page])],
  ])("sends nothing for one %s between being found and written", async (_, change) => {
    const which = await tell(ben, 11);
    const racing = { query: async (sql: string, params: unknown[]) => {
      const result = await pool.query(sql, params);
      if (sql.includes("WITH due")) await change(which);
      return result;
    } } as unknown as typeof pool;
    const mail = memoryTransport();
    expect(await sendNotificationMail({ pool: racing, mail, publicUrl: URL_, secret: "s" })).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent).toEqual([]);
    expect(await state(ben)).toEqual({ failures: 0, wait: null });
  });
});
