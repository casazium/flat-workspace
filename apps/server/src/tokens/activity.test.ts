import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ACTIVITY_PAGE, listActivity, type ActivityView } from "../agent/activity.ts";
import { buildApp } from "../app.ts";
import { createInvite } from "../invites.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { memoryTransport } from "../mail.ts";

/**
 * The activity list (docs/design/m6-ai-mcp.md, "Agent edits"; M6 PR 4b): what agents did, on the Tokens screen. A
 * person sees their own; owners and admins see everyone's in the workspace. It never names a page the one looking
 * can't see, and pages through any number of actions, ties included, with none missed or shown twice.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const WS = "w_act";
const OTHER = "w_act_other";
let app: FastifyInstance;

type Person = { id: string; call: (url: string, workspace?: string) => Promise<LightMyRequestResponse> };
let count = 0;
async function signedIn(role: "owner" | "admin" | "member" | "guest", workspace = WS): Promise<Person> {
  const n = ++count;
  const email = `act${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (method: string, url: string, payload: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { "x-real-ip": `10.8.0.${n}`, origin: ORIGIN, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method: method as "GET", url, headers: h, ...(payload === undefined ? {} : { payload: payload as object }) });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  await raw("POST", "/api/invites/start", { invite: secret });
  await raw("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await raw("POST", "/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await raw("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { id, call: (url, ws = workspace) => raw("GET", url, undefined, { "x-workspace-id": ws }) };
}

let owner: Person;
let admin: Person;
let member: Person;
let other: Person;
let guest: Person;
let outsider: Person;

const page = (id: string, title: string, privateTo: string | null = null, workspace = WS) =>
  pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, scope, owner_id, scope_id) VALUES ($1, $2, $3, 'a', $4, $5, $6)", [
    id,
    workspace,
    title,
    privateTo === null ? "workspace" : "private",
    privateTo,
    privateTo ?? workspace,
  ]);
let seq = 0;
const act = (person: Person | null, pageId: string | null, more: { via?: "chat" | "mcp"; tokenName?: string | null; action?: string; at?: string; workspace?: string } = {}) => {
  const via = more.via ?? "mcp";
  return pool.query("INSERT INTO app.agent_action (id, workspace_id, user_id, via, key, token_name, action, page_id, at) VALUES ($1, $2, $3, $4, 'k', $5, $6, $7, COALESCE($8::timestamptz, now()))", [
    `act_${String(++seq).padStart(5, "0")}`,
    more.workspace ?? WS,
    person?.id ?? null,
    via,
    via === "chat" ? null : (more.tokenName ?? "Laptop"),
    more.action ?? "create_page",
    pageId,
    more.at ?? null,
  ]);
};
type Answer = { actions: ActivityView[]; next: string | null };
const list = async (person: Person, query = "") => {
  const res = await person.call(`/api/tokens/activity${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Answer>();
};
/** Every action, following `next` to the end. */
const all = async (person: Person, who: "mine" | "everyone") => {
  const got: ActivityView[] = [];
  let next: string | null = null;
  let pages = 0;
  do {
    const answer: Answer = await list(person, `?who=${who}${next === null ? "" : `&cursor=${next}`}`);
    got.push(...answer.actions);
    next = answer.next;
    pages++;
  } while (next !== null);
  return { got, pages };
};

beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  await ensureWorkspaceOn(pool, WS, "Acme");
  await ensureWorkspaceOn(pool, OTHER, "Other");
  owner = await signedIn("owner");
  admin = await signedIn("admin");
  member = await signedIn("member");
  other = await signedIn("member");
  guest = await signedIn("guest");
  outsider = await signedIn("owner", OTHER);
}, 120_000);
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  await pool.query("DELETE FROM app.agent_action");
  await pool.query("DELETE FROM app.page WHERE workspace_id IN ($1, $2)", [WS, OTHER]);
  await pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = $1", [WS]);
});

describe("positive", () => {
  it("a member sees what their own agents did, newest first: through which token or chat, what, and on which page", async () => {
    await page("p_plan", "Plan");
    await act(member, "p_plan", { tokenName: "Claude Code", at: "2026-12-01T10:00:00Z" });
    await act(member, "p_plan", { via: "chat", action: "update_row", at: "2026-12-01T11:00:00Z" });
    await act(other, "p_plan", { at: "2026-12-01T12:00:00Z" });
    const { actions, next } = await list(member);
    expect(next).toBeNull();
    expect(actions.map(({ id: _, ...rest }) => rest)).toEqual([
      { at: "2026-12-01T11:00:00.000Z", via: "chat", tokenName: null, action: "update_row", person: { id: member.id, name: expect.any(String) }, page: { id: "p_plan", title: "Plan", trashed: false }, pageMissing: null },
      { at: "2026-12-01T10:00:00.000Z", via: "mcp", tokenName: "Claude Code", action: "create_page", person: { id: member.id, name: expect.any(String) }, page: { id: "p_plan", title: "Plan", trashed: false }, pageMissing: null },
    ]);
    expect((await member.call("/api/tokens/activity")).headers["cache-control"]).toBe("no-store");
  });

  it("owners and admins see everyone's, and their own when they ask for theirs", async () => {
    await page("p_plan", "Plan");
    await act(member, "p_plan");
    await act(other, "p_plan");
    await act(admin, "p_plan");
    for (const manager of [owner, admin]) {
      expect((await list(manager, "?who=everyone")).actions.map((a) => a.person?.id).sort()).toEqual([member.id, other.id, admin.id].sort());
    }
    expect((await list(admin, "?who=mine")).actions.map((a) => a.person?.id)).toEqual([admin.id]);
  });

  it(`pages through more than ${ACTIVITY_PAGE} actions, ${ACTIVITY_PAGE} at a time, with none missed or shown twice`, async () => {
    await page("p_plan", "Plan");
    for (let i = 0; i < ACTIVITY_PAGE * 2 + 20; i++) await act(member, "p_plan", { at: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString() });
    const { got, pages } = await all(member, "mine");
    expect(pages).toBe(3);
    expect(got.length).toBe(ACTIVITY_PAGE * 2 + 20);
    expect(new Set(got.map((a) => a.id)).size).toBe(got.length);
    expect(got.map((a) => a.at)).toEqual([...got.map((a) => a.at)].sort().reverse());
  });
});

describe("negative", () => {
  it("a member can't see everyone's, a guest has none, and someone signed out or outside the workspace is refused", async () => {
    await page("p_plan", "Plan");
    await act(other, "p_plan");
    expect((await member.call("/api/tokens/activity?who=everyone")).statusCode).toBe(403);
    expect((await guest.call("/api/tokens/activity")).statusCode).toBe(403);
    expect((await outsider.call("/api/tokens/activity?who=everyone", WS)).statusCode).toBe(404);
    const signedOut = await app.inject({ method: "GET", url: "/api/tokens/activity", headers: { origin: ORIGIN, "x-workspace-id": WS } });
    expect(signedOut.statusCode).toBe(401);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [WS, member.id]);
    expect((await member.call("/api/tokens/activity")).statusCode).toBe(404);
  });

  it("never names someone else's Private page, not even to an owner, and never lists another workspace's actions", async () => {
    await page("p_secret", "Salary review", member.id);
    await act(member, "p_secret");
    await page("p_away", "Elsewhere", null, OTHER);
    await act(outsider, "p_away", { workspace: OTHER });
    const res = await owner.call("/api/tokens/activity?who=everyone");
    expect(res.body).not.toContain("Salary review");
    expect(res.body).not.toContain("p_secret");
    expect(res.json<Answer>().actions).toEqual([expect.objectContaining({ person: expect.objectContaining({ id: member.id }), page: null, pageMissing: "hidden" })]);
    // Its owner sees it named.
    expect((await list(member)).actions[0]!.page).toEqual({ id: "p_secret", title: "Salary review", trashed: false });
    expect((await list(outsider, "?who=everyone")).actions.map((a) => a.page?.title)).toEqual(["Elsewhere"]);
  });

  it("refuses a made-up place in the list and an unknown choice of whose", async () => {
    for (const query of ["?cursor=nonsense", `?cursor=${Buffer.from('["yesterday","x"]').toString("base64url")}`, `?cursor=${Buffer.from("[1,2]").toString("base64url")}`, "?who=all", "?cursor=", `?cursor=${"A".repeat(401)}`]) {
      expect((await member.call(`/api/tokens/activity${query}`)).statusCode, query).toBe(400);
    }
    expect((await member.call("/api/tokens/activity?extra=1")).statusCode).toBe(400);
  });

  it("refuses a place whose time isn't one, rather than failing on it", async () => {
    const at = (time: string) => `?cursor=${Buffer.from(JSON.stringify([time, "act_00001"])).toString("base64url")}`;
    for (const time of [
      "2026-13-01T10:00:00.000000Z",
      "2026-04-31T10:00:00.000000Z",
      "2026-02-29T10:00:00.000000Z",
      "2026-12-01T25:00:00.000000Z",
      "2026-12-01T10:60:00.000000Z",
      "0099-12-01T10:00:00.000000Z",
      "2026-12-01 10:00:00.123456+00",
      "2026-12-01T10:00:00Z",
    ]) {
      expect((await member.call(`/api/tokens/activity${at(time)}`)).statusCode, time).toBe(400);
    }
    // A leap day is one.
    expect((await member.call(`/api/tokens/activity${at("2028-02-29T10:00:00.000000Z")}`)).statusCode).toBe(200);
  });
});

describe("edge cases", () => {
  it("says so when there's nothing, and when a page went to the trash or was deleted for good", async () => {
    expect(await list(member)).toEqual({ actions: [], next: null });
    await page("p_trashed", "Old notes");
    await page("p_gone", "Gone");
    await act(member, "p_trashed", { action: "trash_page", at: "2026-12-01T10:00:00Z" });
    await act(member, "p_gone", { at: "2026-12-01T09:00:00Z" });
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = 'p_trashed'");
    await pool.query("DELETE FROM app.page WHERE id = 'p_gone'");
    const { actions } = await list(member);
    expect(actions.map((a) => [a.page, a.pageMissing])).toEqual([
      [{ id: "p_trashed", title: "Old notes", trashed: true }, null],
      [null, "deleted"],
    ]);
  });

  it("keeps a removed person's actions for the workspace, and shows none of a deleted account's person", async () => {
    await page("p_plan", "Plan");
    const temp = await signedIn("member");
    await act(temp, "p_plan");
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [WS, temp.id]);
    expect((await list(owner, "?who=everyone")).actions[0]!.person?.id).toBe(temp.id);
    await pool.query(`DELETE FROM auth."user" WHERE id = $1`, [temp.id]);
    expect((await list(owner, "?who=everyone")).actions[0]!.person).toBeNull();
  });

  it("pages through actions made in the same microsecond, and stops where the list ends exactly", async () => {
    await page("p_plan", "Plan");
    const at = "2026-12-01T10:00:00.123456Z";
    for (let i = 0; i < ACTIVITY_PAGE + 7; i++) await act(member, "p_plan", { at });
    const { got, pages } = await all(member, "mine");
    expect([got.length, new Set(got.map((a) => a.id)).size, pages]).toEqual([ACTIVITY_PAGE + 7, ACTIVITY_PAGE + 7, 2]);
    await pool.query("DELETE FROM app.agent_action WHERE id IN (SELECT id FROM app.agent_action ORDER BY id LIMIT 7)");
    const exact = await all(member, "mine");
    expect([exact.got.length, exact.pages]).toEqual([ACTIVITY_PAGE, 1]);
    // One at a time, straight from the function.
    let next: string | null = null;
    const ids: string[] = [];
    do {
      const r: Answer = await listActivity(pool, { workspaceId: WS, userId: member.id }, member.id, next, 1);
      ids.push(...r.actions.map((a) => a.id));
      next = r.next;
    } while (next !== null);
    expect(ids.length).toBe(ACTIVITY_PAGE);
  });

  it("pages the same whatever the database's DateStyle and time zone", async () => {
    await page("p_plan", "Plan");
    for (const at of ["2026-12-01T10:00:00.123456Z", "2026-12-01T10:00:00.123456Z", "2026-12-01T09:59:59.999999Z", "2026-03-29T01:30:00.5Z"]) await act(member, "p_plan", { at });
    const expected = (await listActivity(pool, { workspaceId: WS, userId: member.id }, member.id, null)).actions.map((a) => a.id);
    expect(expected).toHaveLength(4);
    for (const options of ["-c DateStyle=SQL,DMY -c TimeZone=Asia/Kolkata", "-c DateStyle=Postgres,MDY -c TimeZone=America/St_Johns", "-c DateStyle=German -c TimeZone=Europe/London"]) {
      const other = new pg.Pool({ connectionString: db.url, max: 1, options });
      try {
        let next: string | null = null;
        const ids: string[] = [];
        do {
          const r: Answer = await listActivity(other, { workspaceId: WS, userId: member.id }, member.id, next, 1);
          ids.push(...r.actions.map((a) => a.id));
          next = r.next;
        } while (next !== null);
        expect(ids, options).toEqual(expected);
      } finally {
        await other.end();
      }
    }
  });

  it("lists actions while MCP is off: chat's are there too", async () => {
    await pool.query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, false) ON CONFLICT (workspace_id) DO UPDATE SET mcp_enabled = false", [WS]);
    await page("p_plan", "Plan");
    await act(member, "p_plan", { via: "chat" });
    expect((await list(member)).actions.map((a) => a.via)).toEqual(["chat"]);
  });
});
