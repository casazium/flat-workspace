import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { createInvite } from "../invites.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { memoryTransport } from "../mail.ts";
import { MAX_PAGES_PER_GUEST } from "@workspace/access";
import { MAX_BODY_BYTES, MAX_OPS } from "./parse.ts";

/**
 * POST /api/sync/upload through the API (M2 PR 8a): the session, the request's shape and size, and the answer's. The
 * rules themselves are in apply.test.ts. M1's REST page routes are gone (M2 PR 13a): pages are written only here.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let app: FastifyInstance;
const WS = "w_route";
/** What the route reported of each upload's writes to databases (compaction.ts, M3 PR 2). */
const written: number[] = [];
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, onRowsWritten: (n) => void written.push(n) });
  await ensureWorkspaceOn(pool, WS, "Route");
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
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { call, userId };
}

let opN = 0;
const op = (o: Record<string, unknown>) => ({ table: "page", metadata: JSON.stringify({ opId: `r${++opN}`, createdAt: Date.now() }), ...o });
const newPage = (id: string, extra: Record<string, unknown> = {}) => op({ op: "PUT", id, data: { workspace_id: WS, sort_key: "a", title: id, ...extra } });

describe("positive", () => {
  it("reports each upload's applied writes to databases' rows, for a compaction after bulk writes", async () => {
    const me = await signedIn("member");
    written.length = 0;
    const res = await me.call("POST", "/api/sync/upload", {
      installId: "d_rows",
      ops: [
        newPage("r_db", { kind: "database" }),
        newPage("r_row1", { kind: "row", parent_id: "r_db" }),
        op({ op: "PUT", table: "row_values", id: "r_row1", data: { database_id: "r_db", cells: "{}" } }),
        // Refused: a row's values in a database that isn't there. Not counted.
        op({ op: "PUT", table: "row_values", id: "r_row2", data: { database_id: "r_none", cells: "{}" } }),
      ],
    });
    expect(res.json().results.map((r: { status: string }) => r.status)).toEqual(["applied", "applied", "applied", "rejected:not_found"]);
    expect(written).toEqual([2]);
  });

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
});

describe("negative", () => {
  it("reports nothing for an upload that writes no database rows", async () => {
    const me = await signedIn("member");
    written.length = 0;
    expect((await me.call("POST", "/api/sync/upload", { installId: "d_plain", ops: [newPage("r_plain")] })).statusCode).toBe(200);
    expect(written).toEqual([]);
  });

  it("applies nothing sent for another account, and takes the same changes from their own (decision 0121)", async () => {
    const [ada, grace] = [await signedIn("member"), await signedIn("member")];
    const body = { installId: "d1", ops: [newPage("r_theirs")] };
    const res = await grace.call("POST", "/api/sync/upload", body, { "x-changes-by": ada.userId });
    expect([res.statusCode, res.json()]).toEqual([401, { error: "these changes were made by another account" }]);
    expect((await pool.query("SELECT 1 FROM app.page WHERE id = 'r_theirs'")).rowCount).toBe(0);
    for (const wrong of ["", "nobody", `${grace.userId}x`]) expect((await grace.call("POST", "/api/sync/upload", body, { "x-changes-by": wrong })).statusCode, wrong).toBe(401);
    const own = await ada.call("POST", "/api/sync/upload", body, { "x-changes-by": ada.userId });
    expect(own.json().results).toMatchObject([{ status: "applied" }]);
    expect((await pool.query("SELECT created_by FROM app.page WHERE id = 'r_theirs'")).rows).toEqual([{ created_by: ada.userId }]);
  });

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

  it("keeps a Private page from everyone else's uploads, an owner's included: not renamed, not trashed", async () => {
    const me = await signedIn("member");
    const other = await signedIn("owner");
    await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_private", { scope: "private" })] });
    const res = await other.call("POST", "/api/sync/upload", {
      installId: "d2",
      ops: [op({ op: "PATCH", id: "r_private", data: { title: "x" } }), op({ op: "PATCH", id: "r_private", data: { trashed_at: "2026-12-09T00:00:00.000Z" } })],
    });
    expect(res.statusCode).toBe(200);
    // The first is refused; a later change to the same row then waits on it, as every refused row's do.
    expect(res.json().results.map((r: { status: string }) => r.status)).toEqual([expect.stringMatching(/^rejected:/), "skipped:dependency"]);
    const alone = await other.call("POST", "/api/sync/upload", { installId: "d3", ops: [op({ op: "PATCH", id: "r_private", data: { trashed_at: "2026-12-09T00:00:00.000Z" } })] });
    expect(alone.json().results[0].status).toMatch(/^rejected:/);
    expect((await pool.query("SELECT title, trashed_at FROM app.page WHERE id = 'r_private'")).rows[0]).toEqual({ title: "r_private", trashed_at: null });
  });

  it("never deletes a page for good, an owner's upload included, and a guest's of a page shared with them (decision 0164)", async () => {
    const [owner, member] = [await signedIn("owner"), await signedIn("member")];
    await owner.call("POST", "/api/sync/upload", { installId: "del", ops: [newPage("p_kept"), op({ op: "PATCH", id: "p_kept", data: { trashed_at: new Date().toISOString() } })] });
    const refused = { status: "rejected:forbidden", reason: "pages are deleted for good from the trash, while online" };
    for (const who of [owner, member]) {
      const res = await who.call("POST", "/api/sync/upload", { installId: "del2", ops: [op({ op: "DELETE", id: "p_kept" }), op({ op: "DELETE", table: "guest_page", id: `${who.userId}:p_kept` })] });
      expect(res.json()).toEqual({ results: [expect.objectContaining(refused), expect.objectContaining(refused)] });
    }
    expect((await pool.query("SELECT trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = 'p_kept'")).rows).toEqual([{ trashed: true }]);
  });

  it("refuses with the reason an upload that would show a guest too many pages, and writes nothing", async () => {
    const owner = await signedIn("owner");
    const guest = await signedIn("member");
    await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = $1", [guest.userId]);
    await owner.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_cap")] });
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT 'r_cap_' || i, $1, 'r_cap', 'a' FROM generate_series(1, $2) AS i", [WS, MAX_PAGES_PER_GUEST - 2]);
    const shared = await owner.call("POST", "/api/sync/upload", { installId: "d1", ops: [op({ table: "page_share", op: "PUT", id: `${guest.userId}:r_cap`, data: { level: "view" } })] });
    expect(shared.json().results[0].status).toBe("applied");
    const last = await owner.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_cap_last", { parent_id: "r_cap" })] });
    expect(last.json().results[0].status).toBe("applied");
    const res = await owner.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_cap_over", { parent_id: "r_cap", title: "over" })] });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0].status).toMatch(/^rejected:/);
    expect(res.json().results[0].reason).toMatch(/at most/);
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

  it("trashes and restores a page through the upload, back and forth, in one request", async () => {
    const me = await signedIn("member");
    await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [newPage("r_mixed")] });
    const trash = (at: string | null) => op({ op: "PATCH", id: "r_mixed", data: { trashed_at: at } });
    const res = await me.call("POST", "/api/sync/upload", { installId: "d1", ops: [trash("2026-12-09T00:00:00.000Z"), trash(null), trash("2026-12-09T01:00:00.000Z"), trash(null)] });
    expect(res.json().results.map((r: { status: string }) => r.status)).toEqual(["applied", "applied", "applied", "applied"]);
    expect((await pool.query("SELECT trashed_at FROM app.page WHERE id = 'r_mixed'")).rows[0].trashed_at).toBeNull();
  });
});
