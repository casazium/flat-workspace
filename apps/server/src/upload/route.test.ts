import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, WORKSPACE_HEADER } from "../app.ts";
import { createInvite, ensureWorkspace } from "../auth.ts";
import { memoryTransport } from "../mail.ts";
import { MAX_PAGES_PER_GUEST } from "@workspace/access";
import { MAX_BODY_BYTES, MAX_OPS } from "./parse.ts";

/**
 * POST /api/sync/upload through the API (M2 PR 8a): the session, the request's shape and size, and the answer's. The
 * rules themselves are in apply.test.ts. Also M1's REST page routes, which must not show or change Private pages.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let app: FastifyInstance;
const WS = "w_route";
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  await ensureWorkspace(pool, WS, "Route");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

let count = 0;
/** A browser signed in to an account that joined WS with a role. */
async function signedIn(role: "owner" | "member"): Promise<{ call: (method: string, url: string, payload?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>; userId: string }> {
  const n = ++count;
  const ip = `10.9.0.${n}`;
  const email = `route${n}@example.test`;
  const jar = new Map<string, string>();
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const all: Record<string, string> = { "x-real-ip": ip, origin: ORIGIN, ...headers };
    if (jar.size > 0) all["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method: method as "POST", url, headers: all, ...(payload === undefined ? {} : { payload: payload as object }) });
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const pair = line.split(";")[0]!;
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  const { secret } = await createInvite(pool, WS, { role });
  expect((await call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await call("POST", "/api/invites/redeem", { name: `Person ${n}` })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { call, userId };
}

let opN = 0;
const op = (o: Record<string, unknown>) => ({ table: "page", metadata: JSON.stringify({ opId: `r${++opN}`, createdAt: Date.now() }), ...o });
const newPage = (id: string, extra: Record<string, unknown> = {}) => op({ op: "PUT", id, data: { workspace_id: WS, sort_key: "a", title: id, ...extra } });

describe("positive", () => {
  it("answers a member's upload with one result per operation", async () => {
    const me = await signedIn("member");
    const res = await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_one"), op({ op: "PATCH", id: "r_one", data: { title: "renamed" } })] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ results: [expect.objectContaining({ status: "applied" }), expect.objectContaining({ status: "applied" })] });
    expect((await pool.query("SELECT title, created_by FROM app.page WHERE id = 'r_one'")).rows[0]).toEqual({ title: "renamed", created_by: me.userId });
  });

  it("takes a guest's upload, which names no workspace, and answers with refusals as a 200", async () => {
    // Guest invites open with sharing in PR 8b, so this account joins as a member and is made a guest.
    const guest = await signedIn("member");
    await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = $1", [guest.userId]);
    const res = await guest.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_guest")] });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0]).toMatchObject({ status: "rejected:forbidden", reason: "guests can't make top-level pages" });
  });

  it("records the creator of a page made through M1's REST route by an account", async () => {
    const me = await signedIn("member");
    const res = await me.call("POST", "/api/pages", { title: "rest" }, { [WORKSPACE_HEADER]: WS });
    expect(res.statusCode).toBe(201);
    expect((await pool.query("SELECT created_by FROM app.page WHERE id = $1", [res.json().page.id])).rows[0]).toEqual({ created_by: me.userId });
  });
});

describe("negative", () => {
  it("answers 401 without a session, whatever the body", async () => {
    const res = await app.inject({ method: "POST", url: "/api/sync/upload", payload: { installId: "d1", ops: [newPage("r_anon")] } });
    expect(res.statusCode).toBe(401);
    expect((await pool.query("SELECT 1 FROM app.page WHERE id = 'r_anon'")).rowCount).toBe(0);
  });

  it("answers 400 for a malformed request, saying what is wrong, and applies none of it", async () => {
    const me = await signedIn("member");
    const res = await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_bad"), { op: "PUT", table: "page", id: "r_bad2" }] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "ops[1]: metadata is required" });
    expect((await pool.query("SELECT 1 FROM app.page WHERE id = 'r_bad'")).rowCount).toBe(0);
  });

  it("refuses a form post and a body over the limit", async () => {
    const me = await signedIn("member");
    const form = await me.call("POST", "/api/sync/upload", "installId=d1", { "content-type": "text/plain" });
    expect(form.statusCode, form.body).toBe(415);
    const big = { installId: "d1", ops: [newPage("r_big", { title: "x".repeat(MAX_BODY_BYTES) })] };
    const res = await me.call("POST", "/api/sync/upload", big);
    expect(res.statusCode, res.body).toBe(413);
  });

  it("keeps Private pages out of M1's REST routes: not listed, not renamed, not trashed", async () => {
    const me = await signedIn("member");
    const other = await signedIn("owner");
    await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_private", { scope: "private" })] });
    for (const who of [me, other]) {
      const listed = await who.call("GET", "/api/pages", undefined, { [WORKSPACE_HEADER]: WS });
      expect(listed.json().pages.map((p: { id: string }) => p.id)).not.toContain("r_private");
      expect((await who.call("PATCH", "/api/pages/r_private", { title: "x" }, { [WORKSPACE_HEADER]: WS })).statusCode).toBe(404);
      expect((await who.call("POST", "/api/pages/r_private/trash", undefined, { [WORKSPACE_HEADER]: WS })).statusCode).toBe(404);
    }
    expect((await pool.query("SELECT title, trashed_at FROM app.page WHERE id = 'r_private'")).rows[0]).toEqual({ title: "r_private", trashed_at: null });
  });

  it("answers 409 with the reason when a REST write would show a guest too many pages, and writes nothing", async () => {
    const owner = await signedIn("owner");
    const guest = await signedIn("member");
    await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = $1", [guest.userId]);
    await owner.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_cap")] });
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT 'r_cap_' || i, $1, 'r_cap', 'a' FROM generate_series(1, $2) AS i", [WS, MAX_PAGES_PER_GUEST - 2]);
    const shared = await owner.call("POST", "/api/sync/upload", { installId: "d1", ops: [op({ table: "page_share", op: "PUT", id: `${guest.userId}:r_cap`, data: { level: "view" } })] });
    expect(shared.json().results[0].status).toBe("applied");
    expect((await owner.call("POST", "/api/pages", { parentId: "r_cap" }, { [WORKSPACE_HEADER]: WS })).statusCode).toBe(201);
    const res = await owner.call("POST", "/api/pages", { parentId: "r_cap", title: "over" }, { [WORKSPACE_HEADER]: WS });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/at most/);
    expect((await pool.query("SELECT 1 FROM app.page WHERE title = 'over'")).rowCount).toBe(0);
  }, 60_000);
});

describe("edge cases", () => {
  it("takes the most operations in one request", async () => {
    const me = await signedIn("member");
    const ops = Array.from({ length: MAX_OPS }, (_, i) => newPage(`r_many_${i}`));
    const res = await me.call("POST", "/api/sync/upload", { installId: "d1", ops });
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toHaveLength(MAX_OPS);
  }, 60_000);

  it("answers the same request twice with the first answer, as duplicates", async () => {
    const me = await signedIn("member");
    const body = { installId: "d1", ops: [newPage("r_twice")] };
    expect((await me.call("POST", "/api/sync/upload", body)).json().results[0].status).toBe("applied");
    expect((await me.call("POST", "/api/sync/upload", body)).json().results[0]).toMatchObject({ status: "duplicate", originalStatus: "applied" });
  });

  it("restores a page trashed through the upload through M1's route, and the reverse", async () => {
    const me = await signedIn("member");
    await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_mixed")] });
    await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [op({ op: "PATCH", id: "r_mixed", data: { trashed_at: "x" } })] });
    expect((await me.call("POST", "/api/pages/r_mixed/restore", undefined, { [WORKSPACE_HEADER]: WS })).json()).toEqual({ ids: ["r_mixed"] });
    expect((await me.call("POST", "/api/pages/r_mixed/trash", undefined, { [WORKSPACE_HEADER]: WS })).statusCode).toBe(200);
    const res = await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [op({ op: "PATCH", id: "r_mixed", data: { trashed_at: null } })] });
    expect(res.json().results[0].status).toBe("applied");
  });
});
