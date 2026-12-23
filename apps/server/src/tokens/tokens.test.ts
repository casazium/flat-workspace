import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { createInvite } from "../invites.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { memoryTransport } from "../mail.ts";
import {
  bearerOf,
  checkToken,
  countCall,
  hashOf,
  LAST_USED_EVERY_MS,
  makeToken,
  MAX_TOKENS,
  nameOf,
  newToken,
  pruneTokens,
  revokeToken,
  TOKEN,
  TOKEN_CALLS,
  TokenRefusal,
  WORKSPACE_CALLS,
  type TokenView,
} from "./tokens.ts";

/**
 * API tokens (M6 PR 3a, decision 0083): who makes, sees and revokes them; the token shown once and kept as a hash;
 * the check every call makes now (revoked, expired, removed, a guest, MCP off); and the rate limits.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const WS = "w_tok";
const OTHER = "w_tok_other";
let app: FastifyInstance;

type Person = { id: string; call: (method: "GET" | "POST" | "DELETE", url: string, body?: unknown, workspace?: string) => Promise<LightMyRequestResponse> };
let count = 0;
async function signedIn(role: "owner" | "admin" | "member" | "guest", workspace = WS): Promise<Person> {
  const n = ++count;
  const email = `tok${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (method: string, url: string, payload: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { "x-real-ip": `10.9.0.${n}`, origin: ORIGIN, ...headers };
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
  return { id, call: (method, url, body, ws = workspace) => raw(method, url, body, { "x-workspace-id": ws }) };
}

let owner: Person;
let admin: Person;
let member: Person;
let other: Person;
let guest: Person;
const mcp = (on: boolean, workspace = WS) =>
  pool.query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET mcp_enabled = $2", [workspace, on]);
const make = async (person: Person, body: Record<string, unknown> = {}) => {
  const res = await person.call("POST", "/api/tokens", { name: "Laptop", level: "read", ...body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { token: string; view: TokenView };
};
const who = (p: Person, role: "owner" | "admin" | "member" | "guest" = "member") => ({ userId: p.id, workspaceId: WS, role });

beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  await ensureWorkspaceOn(pool, WS, "Acme");
  await ensureWorkspaceOn(pool, OTHER, "Other");
  owner = await signedIn("owner");
  admin = await signedIn("admin");
  member = await signedIn("member");
  other = await signedIn("member");
  guest = await signedIn("guest");
}, 120_000);
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  await pool.query("DELETE FROM app.api_token");
  await pool.query("DELETE FROM app.api_call_count");
  await pool.query("UPDATE app.workspace_member SET removed_at = NULL, role = CASE WHEN user_id = $1 THEN 'owner' WHEN user_id = $2 THEN 'admin' WHEN user_id = $3 THEN 'guest' ELSE 'member' END WHERE workspace_id = $4", [
    owner.id,
    admin.id,
    guest.id,
    WS,
  ]);
  await mcp(true);
});

describe("positive", () => {
  it("makes a token shown once, kept only as its hash and prefix", async () => {
    const res = await member.call("POST", "/api/tokens", { name: "  Claude Code  ", level: "write", expiresInDays: 30 });
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { token, view } = res.json() as { token: string; view: TokenView };
    const memberName = (await pool.query("SELECT name FROM app.workspace_member WHERE user_id = $1 AND workspace_id = $2", [member.id, WS])).rows[0].name;
    expect(token).toMatch(TOKEN);
    expect(view).toMatchObject({ name: "Claude Code", level: "write", prefix: token.slice(0, 9), expired: false, lastUsedAt: null, person: { id: member.id, name: memberName } });
    expect(new Date(view.expiresAt!).getTime() - new Date(view.createdAt).getTime()).toBe(30 * 86_400_000);
    const [row] = (await pool.query("SELECT hash, prefix FROM app.api_token")).rows;
    expect(row.hash.equals(hashOf(token))).toBe(true);
    // Nothing the server keeps, or answers later, holds the token.
    const stored = JSON.stringify((await pool.query("SELECT * FROM app.api_token")).rows);
    expect(stored).not.toContain(token.slice(9));
    expect((await member.call("GET", "/api/tokens")).body).not.toContain(token.slice(9));
  });

  it("lists a member's own tokens, and everyone's for owners and admins", async () => {
    const mine = await make(member, { name: "Mine" });
    const theirs = await make(other, { name: "Theirs" });
    const own = await make(owner, { name: "Owner's" });
    const forMember = (await member.call("GET", "/api/tokens")).json();
    expect(forMember).toEqual({ mcpEnabled: true, mine: [mine.view], everyone: null });
    for (const manager of [owner, admin]) {
      const answer = (await manager.call("GET", "/api/tokens")).json();
      expect(answer.everyone.map((t: TokenView) => t.name).sort()).toEqual(["Mine", "Owner's", "Theirs"]);
    }
    expect((await owner.call("GET", "/api/tokens")).json().mine).toEqual([own.view]);
    expect(theirs.view.person.id).toBe(other.id);
  });

  it("acts as its person at its level while it works, and records when it was last used", async () => {
    const { token, view } = await make(member, { level: "trash" });
    const now = new Date();
    expect(await checkToken(pool, token, now)).toEqual({ tokenId: view.id, tokenName: "Laptop", userId: member.id, workspaceId: WS, role: "member", level: "trash" });
    expect((await member.call("GET", "/api/tokens")).json().mine[0].lastUsedAt).toBe(now.toISOString());
  });

  it("is revoked by its person, or by an owner or admin, and stops at once", async () => {
    const a = await make(member);
    const b = await make(member);
    expect((await member.call("DELETE", `/api/tokens/${a.view.id}`)).statusCode).toBe(204);
    expect((await admin.call("DELETE", `/api/tokens/${b.view.id}`)).statusCode).toBe(204);
    await expect(checkToken(pool, a.token)).rejects.toMatchObject({ status: 401 });
    await expect(checkToken(pool, b.token)).rejects.toMatchObject({ status: 401 });
    expect((await pool.query("SELECT revoked_by FROM app.api_token ORDER BY revoked_by")).rows.map((r) => r.revoked_by).sort()).toEqual([admin.id, member.id].sort());
    expect((await member.call("GET", "/api/tokens")).json().mine).toEqual([]);
  });

  it("counts calls a minute per token and per workspace", async () => {
    const { view } = await make(member);
    const at = new Date("2026-12-14T10:00:30Z");
    for (let i = 0; i < TOKEN_CALLS; i++) await countCall(pool, { tokenId: view.id, workspaceId: WS }, at);
    // The next minute starts again.
    await countCall(pool, { tokenId: view.id, workspaceId: WS }, new Date("2026-12-14T10:01:00Z"));
    expect((await pool.query("SELECT kind, calls FROM app.api_call_count WHERE minute = '2026-12-14T10:00:00Z' ORDER BY kind")).rows).toEqual([
      { kind: "token", calls: TOKEN_CALLS },
      { kind: "workspace", calls: TOKEN_CALLS },
    ]);
  });
});

describe("negative", () => {
  it("refuses guests, and people not signed in", async () => {
    expect((await guest.call("GET", "/api/tokens")).statusCode).toBe(403);
    expect((await guest.call("POST", "/api/tokens", { name: "x", level: "read" })).statusCode).toBe(403);
    const res = await app.inject({ method: "GET", url: "/api/tokens", headers: { origin: ORIGIN, "x-workspace-id": WS } });
    expect(res.statusCode).toBe(401);
    await expect(makeToken(pool, who(guest, "guest"), { name: "x", level: "read" })).rejects.toMatchObject({ status: 403 });
  });

  it("makes none while MCP is off, and a token stops working when it's turned off", async () => {
    const { token } = await make(member);
    await mcp(false);
    const res = await member.call("POST", "/api/tokens", { name: "x", level: "read" });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("this workspace doesn't let members connect their own AI tools");
    expect((await member.call("GET", "/api/tokens")).json().mcpEnabled).toBe(false);
    await expect(checkToken(pool, token)).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/MCP is off/) });
    await pool.query("DELETE FROM app.ai_setting WHERE workspace_id = $1", [WS]);
    await expect(checkToken(pool, token)).rejects.toMatchObject({ status: 403 });
  });

  it("refuses bad names, levels and expiries", async () => {
    for (const body of [
      { name: "", level: "read" },
      { name: "   ", level: "read" },
      { name: "x", level: "admin" },
      { name: "x", level: "read", expiresInDays: 10 },
      { name: "x", level: "read", expiresInDays: "30" },
      { name: "x", level: "read", extra: true },
      { level: "read" },
      { name: "a\u0007b", level: "read" },
      { name: "x".repeat(101), level: "read" },
    ]) {
      expect((await member.call("POST", "/api/tokens", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_token")).rows[0].n).toBe(0);
  });

  it("a member can't revoke someone else's token, nor anyone one in another workspace, and both look missing", async () => {
    const theirs = await make(other);
    const res = await member.call("DELETE", `/api/tokens/${theirs.view.id}`);
    expect(res.statusCode).toBe(404);
    expect((await member.call("DELETE", "/api/tokens/tok_nonexistent00000")).json()).toEqual(res.json());
    const outsider = await signedIn("owner", OTHER);
    expect((await outsider.call("DELETE", `/api/tokens/${theirs.view.id}`)).statusCode).toBe(404);
    expect((await checkToken(pool, theirs.token)).userId).toBe(other.id);
  });

  it("an unknown, malformed, revoked or expired token, and one whose person left, all get the same answer", async () => {
    const expired = await makeToken(pool, who(member), { name: "Soon", level: "read", expiresInDays: 7 }, new Date(Date.now() - 8 * 86_400_000));
    const left = await make(other);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1 AND workspace_id = $2", [other.id, WS]);
    const revoked = await make(member);
    await revokeToken(pool, who(member), revoked.view.id);
    const answers = [];
    for (const t of [newToken().token, "fw_short", null, expired.token, left.token, revoked.token]) {
      const error = await checkToken(pool, t).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TokenRefusal);
      answers.push([(error as TokenRefusal).status, (error as TokenRefusal).message]);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]![0]).toBe(401);
  });

  it("the check itself refuses a token whose person isn't a member, or is a guest, even one the trigger never saw", async () => {
    // Rows written straight into the table after the membership changed, as a bug or a restore could leave them: the
    // trigger only acts on changes to memberships, so here only checkToken's own join stands in the way.
    const straight = async (userId: string) => {
      const t = newToken();
      await pool.query("INSERT INTO app.api_token (id, workspace_id, user_id, name, level, hash, prefix) VALUES ($1, $2, $3, 'Direct', 'read', $4, $5)", [
        `tok_${randomBytes(12).toString("base64url")}`,
        WS,
        userId,
        t.hash,
        t.prefix,
      ]);
      return t.token;
    };
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1 AND workspace_id = $2", [other.id, WS]);
    await expect(checkToken(pool, await straight(other.id))).rejects.toMatchObject({ status: 401 });
    await expect(checkToken(pool, await straight(guest.id))).rejects.toMatchObject({ status: 401 });
    // And a token for no membership at all: someone who was never in the workspace.
    await pool.query("DELETE FROM app.workspace_member WHERE user_id = $1 AND workspace_id = $2", [other.id, WS]);
    await pool.query("DELETE FROM app.api_token WHERE user_id = $1", [other.id]);
    await expect(checkToken(pool, await straight(other.id))).rejects.toMatchObject({ status: 401 });
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ($1, $2, 'member', 'Back')", [WS, other.id]);
  });

  it("a member made a guest loses their tokens, and gets none back when made a member again", async () => {
    const { token } = await make(member);
    await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = $1 AND workspace_id = $2", [member.id, WS]);
    await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE user_id = $1 AND workspace_id = $2", [member.id, WS]);
    await expect(checkToken(pool, token)).rejects.toMatchObject({ status: 401 });
  });

  it("refuses the call over a token's limit, then the workspace's, saying when to try again", async () => {
    const at = new Date("2026-12-14T10:00:45Z");
    const tokens = [];
    for (let i = 0; i < WORKSPACE_CALLS / TOKEN_CALLS + 1; i++) tokens.push((await makeToken(pool, who(i % 2 === 0 ? member : other), { name: `T${i}`, level: "read" })).view.id);
    for (let i = 0; i < TOKEN_CALLS; i++) await countCall(pool, { tokenId: tokens[0]!, workspaceId: WS }, at);
    const over = await countCall(pool, { tokenId: tokens[0]!, workspaceId: WS }, at).catch((e: unknown) => e);
    expect(over).toMatchObject({ status: 429, retryAfterS: 15, message: expect.stringMatching(/this token/) });
    // A call its token's limit refused didn't count against the workspace.
    for (const id of tokens.slice(1, -1)) for (let i = 0; i < TOKEN_CALLS; i++) await countCall(pool, { tokenId: id, workspaceId: WS }, at);
    const full = await countCall(pool, { tokenId: tokens.at(-1)!, workspaceId: WS }, at).catch((e: unknown) => e);
    expect(full).toMatchObject({ status: 429, message: expect.stringMatching(/this workspace/) });
  });
});

describe("edge cases", () => {
  it(`stops at ${MAX_TOKENS} working tokens a person, counting neither revoked nor expired ones`, async () => {
    const past = new Date(Date.now() - 8 * 86_400_000);
    await makeToken(pool, who(member), { name: "Old", level: "read", expiresInDays: 7 }, past);
    const first = await make(member, { name: "0" });
    for (let i = 1; i < MAX_TOKENS; i++) await make(member, { name: String(i) });
    const res = await member.call("POST", "/api/tokens", { name: "one more", level: "read" });
    expect(res.statusCode).toBe(409);
    await member.call("DELETE", `/api/tokens/${first.view.id}`);
    await make(member, { name: "after revoking" });
    // Someone else's count is their own.
    await make(other);
  });

  it("two made at once at the limit don't both get through", async () => {
    for (let i = 0; i < MAX_TOKENS - 1; i++) await makeToken(pool, who(member), { name: String(i), level: "read" });
    const results = await Promise.allSettled([makeToken(pool, who(member), { name: "a", level: "read" }), makeToken(pool, who(member), { name: "b", level: "read" })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("a token is checked at its expiry to the millisecond", async () => {
    const made = new Date("2026-12-01T00:00:00Z");
    const { token } = await makeToken(pool, who(member), { name: "Week", level: "read", expiresInDays: 7 }, made);
    const end = new Date(made.getTime() + 7 * 86_400_000);
    expect((await checkToken(pool, token, new Date(end.getTime() - 1))).userId).toBe(member.id);
    await expect(checkToken(pool, token, end)).rejects.toMatchObject({ status: 401 });
  });

  it("writes its last use at most once a minute", async () => {
    const { token, view } = await make(member);
    const t0 = new Date("2026-12-14T10:00:00Z");
    const lastUsed = async () => (await pool.query("SELECT last_used_at FROM app.api_token WHERE id = $1", [view.id])).rows[0].last_used_at.toISOString();
    await checkToken(pool, token, t0);
    await checkToken(pool, token, new Date(t0.getTime() + LAST_USED_EVERY_MS - 1));
    expect(await lastUsed()).toBe(t0.toISOString());
    await checkToken(pool, token, new Date(t0.getTime() + LAST_USED_EVERY_MS));
    expect(await lastUsed()).toBe(new Date(t0.getTime() + LAST_USED_EVERY_MS).toISOString());
    // A call that arrives with an older time never moves it back.
    await checkToken(pool, token, new Date(t0.getTime() - 2 * LAST_USED_EVERY_MS));
    expect(await lastUsed()).toBe(new Date(t0.getTime() + LAST_USED_EVERY_MS).toISOString());
  });

  it("reads a token from an Authorization header only as a bearer token of the right shape", () => {
    const { token } = newToken();
    expect(bearerOf(`Bearer ${token}`)).toBe(token);
    expect(bearerOf(`bearer\t${token} `)).toBe(token);
    for (const header of [undefined, [`Bearer ${token}`], token, `Basic ${token}`, `Bearer ${token} extra`, `Bearer ${token}x`, "Bearer ", `Bearer  ${token.slice(0, -1)}`]) {
      expect(bearerOf(header as string | undefined)).toBeNull();
    }
  });

  it("names: trimmed, 1 to 100 characters counted as people count them, Unicode included", () => {
    expect(nameOf("  Ünïcödé 🔑 ")).toBe("Ünïcödé 🔑");
    expect(nameOf("🔑".repeat(100))).toBe("🔑".repeat(100));
    expect(() => nameOf("🔑".repeat(101))).toThrow(TokenRefusal);
    expect(() => nameOf(42)).toThrow(/a name is needed/);
    // Nothing that turns text around, hides in it, or controls a terminal.
    for (const c of ["\u0085", "\u009f", "\u200b", "\u200e", "\u2028", "\u202e", "\u2066", "\u2069", "\ufeff", "\u0007"]) {
      expect(() => nameOf(`a${c}b`), JSON.stringify(c)).toThrow(/control or invisible/);
    }
    // Letters people write stay: accents, CJK, Arabic, and emoji joined by a zero-width joiner.
    expect(nameOf("日本語 عربي 👩‍💻")).toBe("日本語 عربي 👩‍💻");
  });

  it("an owner or admin revokes any token in their workspace, and a second revocation looks missing", async () => {
    const { view } = await make(member);
    expect((await owner.call("DELETE", `/api/tokens/${view.id}`)).statusCode).toBe(204);
    expect((await owner.call("DELETE", `/api/tokens/${view.id}`)).statusCode).toBe(404);
  });

  it("prunes counts older than an hour and tokens stopped 90 days ago, and nothing newer", async () => {
    const now = new Date("2026-12-14T12:00:00Z");
    await pool.query("INSERT INTO app.api_call_count (kind, id, minute, calls) VALUES ('token', 'a', '2026-12-14T10:59:00Z', 1), ('token', 'a', '2026-12-14T11:00:00Z', 1)");
    const old = await makeToken(pool, who(member), { name: "old", level: "read" }, new Date("2026-08-01T00:00:00Z"));
    const recent = await make(member);
    await pool.query("UPDATE app.api_token SET revoked_at = $2 WHERE id = $1", [old.view.id, new Date("2026-09-15T11:59:59Z")]);
    await pool.query("UPDATE app.api_token SET revoked_at = $2 WHERE id = $1", [recent.view.id, new Date("2026-09-15T12:00:01Z")]);
    // Expired long ago and never revoked: gone. Expired long ago but revoked lately: kept from its revocation. Neither: kept.
    const lapsed = await makeToken(pool, who(member), { name: "lapsed", level: "read", expiresInDays: 7 }, new Date("2026-08-01T00:00:00Z"));
    const lateRevoke = await makeToken(pool, who(member), { name: "late", level: "read", expiresInDays: 7 }, new Date("2026-08-01T00:00:00Z"));
    await pool.query("UPDATE app.api_token SET revoked_at = $2 WHERE id = $1", [lateRevoke.view.id, new Date("2026-12-01T00:00:00Z")]);
    const forever = await make(member, { name: "forever" });
    expect(await pruneTokens(pool, now)).toBe(3);
    expect((await pool.query("SELECT id FROM app.api_token ORDER BY id")).rows.map((r) => r.id).sort()).toEqual([recent.view.id, lateRevoke.view.id, forever.view.id].sort());
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_token WHERE id = $1", [lapsed.view.id])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT minute FROM app.api_call_count")).rows).toEqual([{ minute: new Date("2026-12-14T11:00:00Z") }]);
  });

  it("a removal that holds the membership while a token is being made wins: no token is made", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.workspace_member WHERE user_id = $1 AND workspace_id = $2 FOR UPDATE", [member.id, WS]);
      let settled = false;
      const made = makeToken(pool, who(member), { name: "racing", level: "read" }).finally(() => (settled = true));
      // Making waits on the membership row while the removal holds it.
      await new Promise((r) => setTimeout(r, 200));
      expect(settled).toBe(false);
      await holder.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1 AND workspace_id = $2", [member.id, WS]);
      await holder.query("COMMIT");
      await expect(made).rejects.toMatchObject({ status: 403 });
    } finally {
      holder.release();
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_token")).rows[0].n).toBe(0);
  });

  it("a token made just before its person's removal is revoked by it", async () => {
    const { token } = await makeToken(pool, who(member), { name: "before", level: "read" });
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1 AND workspace_id = $2", [member.id, WS]);
    await expect(checkToken(pool, token)).rejects.toMatchObject({ status: 401 });
  });
});
