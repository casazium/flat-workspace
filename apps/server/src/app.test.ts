import { ACCESS_CHANNEL, parseNotice } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import pg from "pg";
import { DEV_SECRET, verifyToken } from "@workspace/tokens";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, cookieValue, SESSION_COOKIE, SYNC_TOKEN_S } from "./app.ts";
import { createInvite, ensureWorkspace } from "./auth.ts";
import type { Page } from "./pages.ts";

/** The API through Fastify's inject, against a fresh Postgres database (docs/design/m1-editor.md, PR 4). */

const db = await testDatabase();
const pool = db.pool;
let app: FastifyInstance;
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false });
  await ensureWorkspace(pool, "w_studio", "Studio");
  await ensureWorkspace(pool, "w_other", "Other");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

/** Signs in through a new invite to the workspace and returns the cookie header to send. */
async function signIn(workspace = "w_studio", name = "Ada"): Promise<string> {
  const invite = await createInvite(pool, workspace);
  const res = await app.inject({ method: "POST", url: "/api/invites/accept", payload: { invite: invite.secret, name } });
  expect(res.statusCode).toBe(200);
  const setCookie = String(res.headers["set-cookie"]);
  return setCookie.split(";")[0]!;
}
const call = (cookie: string, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = async (cookie: string, body: Record<string, unknown> = {}): Promise<Page> => {
  const res = await call(cookie, "POST", "/api/pages", body);
  expect(res.statusCode).toBe(201);
  return res.json<{ page: Page }>().page;
};
const listed = async (cookie: string, trashed = false) =>
  (await call(cookie, "GET", `/api/pages${trashed ? "?trashed=true" : ""}`)).json<{ pages: Page[] }>().pages;

/** The access notices sent while `work` runs, read from a listening connection. */
async function noticesDuring(work: () => Promise<unknown>): Promise<unknown[]> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  const received: unknown[] = [];
  client.on("notification", (n) => n.channel === ACCESS_CHANNEL && received.push(parseNotice(n.payload)));
  await client.query(`LISTEN ${ACCESS_CHANNEL}`);
  try {
    await work();
    // A notice arrives after its commit; a round trip on this connection lets anything sent before it through.
    await client.query("SELECT 1");
    await new Promise((r) => setTimeout(r, 50));
    return received;
  } finally {
    await client.end();
  }
}

describe("positive", () => {
  it("signs in with an invite and a name, and reports who and where you are", async () => {
    const cookie = await signIn("w_studio", "  Ada Lovelace ");
    const me = await call(cookie, "GET", "/api/me");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ user: { name: "Ada Lovelace" }, workspace: { id: "w_studio", name: "Studio" } });
  });

  it("sets a session cookie that is httpOnly and SameSite=Lax, and Secure in production", async () => {
    const invite = await createInvite(pool, "w_studio");
    const res = await app.inject({ method: "POST", url: "/api/invites/accept", payload: { invite: invite.secret, name: "Ada" } });
    expect(String(res.headers["set-cookie"])).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000$`));
    const prod = buildApp({ pool, tokenSecret: DEV_SECRET, production: true });
    const again = await createInvite(pool, "w_studio");
    const secure = await prod.inject({ method: "POST", url: "/api/invites/accept", payload: { invite: again.secret, name: "Ada" } });
    expect(String(secure.headers["set-cookie"])).toMatch(/; Secure$/);
    await prod.close();
  });

  it("issues a sync token for the user and name, naming no workspace, which apps/sync's check accepts", async () => {
    const cookie = await signIn("w_studio", "Grace");
    const me = (await call(cookie, "GET", "/api/me")).json<{ user: { id: string } }>();
    const res = await call(cookie, "POST", "/api/session/token");
    expect(res.statusCode).toBe(200);
    const { token, expiresAt } = res.json<{ token: string; expiresAt: string }>();
    const claims = verifyToken(token, { secret: DEV_SECRET });
    expect(claims).toMatchObject({ sub: me.user.id, name: "Grace" });
    expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"))).not.toHaveProperty("ws");
    expect(claims.exp - claims.iat).toBe(SYNC_TOKEN_S);
    expect(Date.parse(expiresAt)).toBe(claims.exp * 1000);
  });

  it("creates pages in order, renames them and lists them; creating writes no body", async () => {
    const cookie = await signIn();
    const a = await create(cookie, { title: "Roadmap", icon: "🗺️" });
    const b = await create(cookie, { title: "Notes" });
    const child = await create(cookie, { title: "Q1", parentId: a.id });
    expect(a.sortKey < b.sortKey).toBe(true);
    expect(child.parentId).toBe(a.id);
    const renamed = await call(cookie, "PATCH", `/api/pages/${b.id}`, { title: "Meeting notes", icon: "📝" });
    expect(renamed.json<{ page: Page }>().page).toMatchObject({ title: "Meeting notes", icon: "📝" });
    const pages = await listed(cookie);
    expect(pages.map((p) => p.id)).toEqual(expect.arrayContaining([a.id, b.id, child.id]));
    expect(pages.findIndex((p) => p.id === a.id)).toBeLessThan(pages.findIndex((p) => p.id === child.id));
    const bodies = await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = ANY($1)", [[a.id, b.id, child.id]]);
    expect(bodies.rowCount).toBe(0);
  });

  it("trashes a page with the pages under it, and restores them together", async () => {
    const cookie = await signIn();
    const parent = await create(cookie, { title: "Parent" });
    const child = await create(cookie, { title: "Child", parentId: parent.id });
    let trashed!: Awaited<ReturnType<typeof call>>;
    const notices = await noticesDuring(async () => (trashed = await call(cookie, "POST", `/api/pages/${parent.id}/trash`)));
    expect(trashed.json<{ ids: string[] }>().ids.sort()).toEqual([child.id, parent.id].sort());
    // apps/sync is told to re-check the connections to both pages.
    expect(notices).toHaveLength(1);
    expect((notices[0] as { pages: string[] }).pages.sort()).toEqual([child.id, parent.id].sort());
    expect((await listed(cookie)).map((p) => p.id)).not.toContain(child.id);
    expect((await listed(cookie, true)).map((p) => p.id)).toEqual(expect.arrayContaining([parent.id, child.id]));
    const restored = await call(cookie, "POST", `/api/pages/${parent.id}/restore`);
    expect(restored.json<{ ids: string[] }>().ids.sort()).toEqual([child.id, parent.id].sort());
    expect((await listed(cookie)).find((p) => p.id === child.id)?.parentId).toBe(parent.id);
  });

  it("lists the members of the session's workspace only, by name", async () => {
    const zed = await signIn("w_studio", "Zed");
    await signIn("w_studio", "Ann");
    await signIn("w_other", "Outsider");
    const res = await call(zed, "GET", "/api/members");
    const names = res.json<{ members: Array<{ id: string; name: string }> }>().members.map((m) => m.name);
    expect(names).toContain("Ann");
    expect(names).toContain("Zed");
    expect(names).not.toContain("Outsider");
    expect(names).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("signs out: the session stops working and the cookie is cleared", async () => {
    const cookie = await signIn();
    const out = await call(cookie, "POST", "/api/sign-out");
    expect(out.statusCode).toBe(200);
    expect(String(out.headers["set-cookie"])).toContain(`${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    expect((await call(cookie, "GET", "/api/me")).statusCode).toBe(401);
  });
});

describe("negative", () => {
  it("refuses every session route without a valid session", async () => {
    for (const cookie of ["", `${SESSION_COOKIE}=nope`, `${SESSION_COOKIE}=${"A".repeat(43)}`]) {
      expect((await call(cookie, "GET", "/api/me")).statusCode).toBe(401);
      expect((await call(cookie, "POST", "/api/session/token")).statusCode).toBe(401);
      expect((await call(cookie, "GET", "/api/pages")).statusCode).toBe(401);
      expect((await call(cookie, "GET", "/api/members")).statusCode).toBe(401);
      expect((await call(cookie, "POST", "/api/pages", {})).statusCode).toBe(401);
    }
  });

  it("refuses invites that are unknown, expired, revoked or used up, all with the same answer", async () => {
    const accept = (invite: string) => app.inject({ method: "POST", url: "/api/invites/accept", payload: { invite, name: "Eve" } });
    const expired = await createInvite(pool, "w_studio");
    await pool.query("UPDATE app.invite SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    const revoked = await createInvite(pool, "w_studio");
    await pool.query("UPDATE app.invite SET revoked_at = now() WHERE id = $1", [revoked.id]);
    const once = await createInvite(pool, "w_studio", { maxUses: 1 });
    expect((await accept(once.secret)).statusCode).toBe(200);
    for (const secret of ["B".repeat(43), "short", expired.secret, revoked.secret, once.secret]) {
      const res = await accept(secret);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "this invite link isn't valid" });
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("never shows or changes another workspace's pages", async () => {
    const mine = await signIn("w_studio");
    const theirs = await signIn("w_other", "Mallory");
    const page = await create(mine, { title: "Private" });
    expect((await listed(theirs)).map((p) => p.id)).not.toContain(page.id);
    expect((await call(theirs, "PATCH", `/api/pages/${page.id}`, { title: "Pwned" })).statusCode).toBe(404);
    expect((await call(theirs, "POST", `/api/pages/${page.id}/trash`)).statusCode).toBe(404);
    expect((await call(theirs, "POST", "/api/pages", { parentId: page.id })).statusCode).toBe(404);
    expect((await listed(mine)).find((p) => p.id === page.id)?.title).toBe("Private");
  });

  it("refuses bad bodies: unknown fields, wrong types, too long, unpaired surrogates, form posts", async () => {
    const cookie = await signIn();
    const page = await create(cookie);
    const bad: Array<[string, unknown]> = [
      ["POST", { title: 123 }],
      ["POST", { title: "x", owner: "me" }],
      ["POST", { title: "x".repeat(2001) }],
      ["POST", { icon: "" }],
      ["POST", { title: "\ud800" }],
      ["PATCH", {}],
      ["PATCH", { icon: "x".repeat(65) }],
      ["PATCH", { title: "ok", icon: "\udc00" }],
    ];
    for (const [method, payload] of bad) {
      const res = await call(cookie, method as "POST", method === "POST" ? "/api/pages" : `/api/pages/${page.id}`, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded"]) {
      const form = await app.inject({ method: "POST", url: "/api/pages", headers: { cookie, "content-type": contentType }, payload: "title=x" });
      expect(form.statusCode).toBe(415);
    }
    const name = await app.inject({ method: "POST", url: "/api/invites/accept", payload: { invite: "C".repeat(43), name: "   " } });
    expect(name.statusCode).toBe(400);
  });

  it("refuses to rename a trashed page, trash it twice, or restore a page that isn't trashed", async () => {
    const cookie = await signIn();
    const page = await create(cookie);
    expect((await call(cookie, "POST", `/api/pages/${page.id}/restore`)).statusCode).toBe(404);
    expect((await call(cookie, "POST", `/api/pages/${page.id}/trash`)).statusCode).toBe(200);
    // A refused trash changes nothing, so it tells apps/sync nothing.
    expect(await noticesDuring(async () => expect((await call(cookie, "POST", `/api/pages/${page.id}/trash`)).statusCode).toBe(404))).toEqual([]);
    expect((await call(cookie, "PATCH", `/api/pages/${page.id}`, { title: "x" })).statusCode).toBe(404);
    expect((await call(cookie, "POST", "/api/pages", { parentId: page.id })).statusCode).toBe(404);
  });

  it("answers an unexpected failure with a bare 500, not the error's text", async () => {
    const broken = await testDatabase();
    const brokenApp = buildApp({ pool: broken.pool, tokenSecret: DEV_SECRET, production: false });
    await ensureWorkspace(broken.pool, "w_b", "B");
    const invite = await createInvite(broken.pool, "w_b");
    await broken.pool.query("DROP TABLE app.session");
    const res = await brokenApp.inject({ method: "POST", url: "/api/invites/accept", payload: { invite: invite.secret, name: "Ada" } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal error" });
    expect((await broken.pool.query("SELECT uses FROM app.invite WHERE id = $1", [invite.id])).rows[0].uses).toBe(0);
    await brokenApp.close();
    await broken.drop();
  });
});

describe("edge cases", () => {
  it("brings a page back at the top level when its parent is still in the trash", async () => {
    const cookie = await signIn();
    const top = await create(cookie, { title: "Top" });
    const parent = await create(cookie, { title: "Parent" });
    const child = await create(cookie, { title: "Child", parentId: parent.id });
    await call(cookie, "POST", `/api/pages/${parent.id}/trash`);
    const res = await call(cookie, "POST", `/api/pages/${child.id}/restore`);
    expect(res.json<{ ids: string[] }>().ids).toEqual([child.id]);
    const back = (await listed(cookie)).find((p) => p.id === child.id)!;
    expect(back.parentId).toBeNull();
    expect(back.sortKey > top.sortKey).toBe(true);
    expect((await listed(cookie)).map((p) => p.id)).not.toContain(parent.id);
  });

  it("doesn't restore a child that was trashed on its own before its parent", async () => {
    const cookie = await signIn();
    const parent = await create(cookie);
    const early = await create(cookie, { parentId: parent.id });
    const late = await create(cookie, { parentId: parent.id });
    await call(cookie, "POST", `/api/pages/${early.id}/trash`);
    await new Promise((r) => setTimeout(r, 5));
    await call(cookie, "POST", `/api/pages/${parent.id}/trash`);
    const ids = (await call(cookie, "POST", `/api/pages/${parent.id}/restore`)).json<{ ids: string[] }>().ids;
    expect(ids.sort()).toEqual([late.id, parent.id].sort());
    expect((await listed(cookie, true)).map((p) => p.id)).toContain(early.id);
  });

  it("accepts an empty body for a new page, empty and maximum titles, Unicode, and clearing the icon", async () => {
    const cookie = await signIn();
    const bare = await app.inject({ method: "POST", url: "/api/pages", headers: { cookie } });
    expect(bare.statusCode).toBe(201);
    expect(bare.json<{ page: Page }>().page).toMatchObject({ title: "", icon: null, parentId: null });
    const long = await create(cookie, { title: "𝄞".repeat(1000) + "x".repeat(1000), icon: "👩🏽‍💻" });
    expect(long.title).toHaveLength(3000);
    const cleared = await call(cookie, "PATCH", `/api/pages/${long.id}`, { icon: null });
    expect(cleared.json<{ page: Page }>().page).toMatchObject({ icon: null, title: long.title });
  });

  it("lets a several-use invite sign several people in, each a separate user, and stops at the limit", async () => {
    const invite = await createInvite(pool, "w_studio", { maxUses: 2 });
    const accept = () => app.inject({ method: "POST", url: "/api/invites/accept", payload: { invite: invite.secret, name: "Team" } });
    const [a, b, c] = await Promise.all([accept(), accept(), accept()]);
    expect([a!, b!, c!].map((r) => r.statusCode).sort()).toEqual([200, 200, 403]);
    const ids = [a!, b!, c!].filter((r) => r.statusCode === 200).map((r) => r.json<{ user: { id: string } }>().user.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("refuses a request with two session cookies, and an expired session", async () => {
    const cookie = await signIn();
    expect((await call(`${cookie}; ${cookie}`, "GET", "/api/me")).statusCode).toBe(401);
    expect(cookieValue(`other=1; ${cookie}`)).toBe(cookie.split("=")[1]);
    expect(cookieValue(undefined)).toBeUndefined();
    await pool.query("UPDATE app.session SET expires_at = now() - interval '1 second'");
    expect((await call(cookie, "GET", "/api/me")).statusCode).toBe(401);
  });

  it("signs out without a session, and twice, without error", async () => {
    expect((await call("", "POST", "/api/sign-out")).statusCode).toBe(200);
    const cookie = await signIn();
    expect((await call(cookie, "POST", "/api/sign-out")).statusCode).toBe(200);
    expect((await call(cookie, "POST", "/api/sign-out")).statusCode).toBe(200);
    expect((await call(`${SESSION_COOKIE}=x`, "POST", "/api/sign-out")).statusCode).toBe(200);
  });
});
