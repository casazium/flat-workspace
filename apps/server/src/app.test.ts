import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET, verifyToken } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, logOptions, SYNC_TOKEN_S, WORKSPACE_HEADER } from "./app.ts";
import { createInvite, ensureWorkspace } from "./invites.ts";
import { ensureWorkspaceOn } from "./plans/testing.ts";
import { memoryTransport } from "./mail.ts";
import { newSecret } from "./secrets.ts";

/**
 * The API's own routes through Fastify's inject, against a fresh Postgres database: the sync token for `apps/sync`,
 * scoped to a workspace the account is in, and the removal of M1's sign-in, sessions and REST page routes (M2 PR 13a).
 * Accounts, invites and links have their own tests (accounts.test.ts, links.test.ts, upload/route.test.ts).
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let app: FastifyInstance;
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  await ensureWorkspaceOn(pool, "w_studio", "Studio");
  await ensureWorkspaceOn(pool, "w_other", "Other");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

type Call = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
let count = 0;
/** A browser signed in to an account that joined `workspace` with `role` under `name`. */
async function signedIn(role: "owner" | "member" | "guest" = "member", name = "Grace", workspace = "w_studio"): Promise<{ call: Call; userId: string }> {
  const n = ++count;
  const ip = `10.8.0.${n}`;
  const email = `app${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, headers = {}) => {
    const all: Record<string, string> = { "x-real-ip": ip, origin: ORIGIN, ...headers };
    if (jar.size > 0) all["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method, url, headers: all, ...(payload === undefined ? {} : { payload: payload as object }) });
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const pair = line.split(";")[0]!;
      const [key, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (value === "") jar.delete(key);
      else jar.set(key, value);
    }
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  expect((await call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { call, userId };
}
/** Asks for a sync token in `workspace`; null sends no workspace header. */
const token = (call: Call, workspace: string | null = "w_studio") =>
  call("POST", "/api/session/token", undefined, workspace === null ? {} : { [WORKSPACE_HEADER]: workspace });

/** M1's routes, every one of which is gone. */
const M1_ROUTES: ReadonlyArray<[method: "GET" | "POST" | "PATCH", url: string, payload?: object]> = [
  ["POST", "/api/invites/accept", { invite: "x", name: "Ada" }],
  ["GET", "/api/me"],
  ["GET", "/api/members"],
  ["POST", "/api/sign-out"],
  ["GET", "/api/pages"],
  ["GET", "/api/pages?trashed=true"],
  ["POST", "/api/pages", { title: "M1" }],
  ["PATCH", "/api/pages/p_1", { title: "M1" }],
  ["POST", "/api/pages/p_1/trash"],
  ["POST", "/api/pages/p_1/restore"],
];

describe("positive", () => {
  it("issues a sync token for the account and its name, naming no workspace, which apps/sync's check accepts", async () => {
    const me = await signedIn("member", "Grace");
    const res = await token(me.call);
    expect(res.statusCode).toBe(200);
    const { token: issued, expiresAt } = res.json<{ token: string; expiresAt: string }>();
    const claims = verifyToken(issued, { secret: DEV_SECRET });
    expect(claims).toMatchObject({ sub: me.userId, name: "Grace" });
    expect(JSON.parse(Buffer.from(issued.split(".")[1]!, "base64url").toString("utf8"))).not.toHaveProperty("ws");
    expect(claims.exp - claims.iat).toBe(SYNC_TOKEN_S);
    expect(Date.parse(expiresAt)).toBe(claims.exp * 1000);
  });

  it("gives a guest a sync token too: apps/sync decides each page from their shares", async () => {
    const guest = await signedIn("guest", "Gus");
    const res = await token(guest.call);
    expect(res.statusCode).toBe(200);
    expect(verifyToken(res.json<{ token: string }>().token, { secret: DEV_SECRET })).toMatchObject({ sub: guest.userId, name: "Gus" });
  });

  it("gives a token for each workspace the account is in", async () => {
    const me = await signedIn("member", "Two places");
    const { secret } = await createInvite(pool, "w_other", { role: "owner" });
    expect((await me.call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
    expect((await me.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).statusCode).toBe(200);
    for (const workspace of ["w_studio", "w_other"]) expect((await token(me.call, workspace)).statusCode).toBe(200);
  });
});

describe("negative", () => {
  it("logs no query string, where an unsubscribe token or Google's code would be (M7 PR 6)", async () => {
    const logged: string[] = [];
    const logging = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, logger: { level: "info", stream: { write: (line) => void logged.push(line) } } });
    try {
      await logging.inject({ method: "GET", url: "/api/email/unsubscribe?t=secret-unsubscribe-token" });
      await logging.inject({ method: "GET", url: "/api/auth/callback/google?code=secret-google-code&state=secret-state" });
      // A path that doesn't exist, whose default answer would log the address in its message.
      const missing = await logging.inject({ method: "GET", url: "/api/email/unsubscribe-old?t=secret-old-token" });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: "not found" });
      expect(logged.join("")).not.toContain("secret-");
      expect(logged.some((line) => line.includes('"url":"/api/email/unsubscribe"'))).toBe(true);
    } finally {
      await logging.close();
    }
  });

  it("answers 401 for a token without a session, whatever the workspace header says", async () => {
    for (const headers of [{}, { [WORKSPACE_HEADER]: "w_studio" }, { [WORKSPACE_HEADER]: "not one" }]) {
      const res = await app.inject({ method: "POST", url: "/api/session/token", headers });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "sign in first" });
    }
  });

  it("asks a signed-in account to name the workspace, as one id", async () => {
    const me = await signedIn();
    const missing = await token(me.call, null);
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({ error: `name the workspace in ${WORKSPACE_HEADER}` });
    for (const bad of ["two words", "", " "]) {
      const res = await token(me.call, bad);
      expect([bad, res.statusCode]).toEqual([bad, 400]);
      expect(res.json()).toEqual({ error: `${WORKSPACE_HEADER} must name one workspace` });
    }
  });

  it("gives the same 404 for a workspace that doesn't exist, one the account isn't in, and one it was removed from", async () => {
    const me = await signedIn();
    for (const workspace of ["w_nowhere", "w_other"]) {
      const res = await token(me.call, workspace);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "no such workspace" });
    }
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [me.userId]);
    expect((await token(me.call)).statusCode).toBe(404);
  });

  it("no longer has any of M1's routes, signed in or not", async () => {
    const me = await signedIn("owner");
    for (const [method, url, payload] of M1_ROUTES) {
      const anonymous = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
      expect([anonymous.statusCode, url]).toEqual([404, url]);
      const signed = await me.call(method, url, payload, { [WORKSPACE_HEADER]: "w_studio" });
      expect([signed.statusCode, url]).toEqual([404, url]);
    }
  });

  it("doesn't let M1's session cookie sign anyone in: its table is gone (M2 PR 13c)", async () => {
    const secret = newSecret();
    await expect(pool.query("SELECT 1 FROM app.session")).rejects.toThrow(/does not exist/);
    const cookie = `fw_session=${secret}`;
    for (const url of ["/api/session/token", "/api/powersync/token", "/api/sync/upload"]) {
      const res = await app.inject({ method: "POST", url, headers: { cookie, [WORKSPACE_HEADER]: "w_studio" }, payload: {} });
      expect([res.statusCode, url]).toEqual([401, url]);
    }
    expect((await app.inject({ method: "GET", url: "/api/account", headers: { cookie } })).statusCode).toBe(401);
  });

  it("answers an unexpected failure with a bare 500, not the error's text", async () => {
    const broken = await testDatabase();
    const brokenApp = buildApp({ pool: broken.pool, tokenSecret: DEV_SECRET, production: false });
    await ensureWorkspace(broken.pool, "w_b", "B");
    const invite = await createInvite(broken.pool, "w_b", { role: "member" });
    await broken.pool.query("DROP TABLE app.invite_redemption");
    const res = await brokenApp.inject({ method: "POST", url: "/api/invites/start", payload: { invite: invite.secret } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal error" });
    expect(res.headers["set-cookie"]).toBeUndefined();
    await brokenApp.close();
    await broken.drop();
  });
});

describe("edge cases", () => {
  it("turns the logger off as asked, and keeps a given level and stream along with the redaction", () => {
    expect(logOptions(false)).toBe(false);
    expect(logOptions(undefined)).toBe(false);
    expect(logOptions(true)).toEqual({ serializers: { req: expect.any(Function) } });
    const write = () => {};
    expect(logOptions({ level: "warn", stream: { write } })).toMatchObject({ level: "warn", stream: { write } });
    const req = (logOptions(true) as { serializers: { req: (r: object) => { url: string } } }).serializers.req;
    expect(req({ method: "GET", url: "/a?b=c?d", ip: "10.0.0.1" })).toEqual({ method: "GET", url: "/a", remoteAddress: "10.0.0.1" });
    expect(req({ method: "GET", url: "/", host: "x.test" })).toMatchObject({ url: "/", host: "x.test" });
  });

  it("deletes an account only within minutes of a real sign-in, and a fresh code makes it recent again (M7 PR 4)", async () => {
    await ensureWorkspaceOn(pool, "w_leaving", "Leaving");
    const { call, userId } = await signedIn("owner", "Ada", "w_leaving");
    const email = (await pool.query<{ email: string }>(`SELECT email FROM auth."user" WHERE id = $1`, [userId])).rows[0]!.email;
    // Eleven minutes on, the session still works but is too old to delete with.
    await pool.query(`UPDATE auth."session" SET "createdAt" = now() - interval '11 minutes' WHERE "userId" = $1`, [userId]);
    expect((await call("GET", "/api/account/deletion")).json()).toMatchObject({ signInNeeded: true });
    const old = await call("POST", "/api/account/delete", {});
    expect(old.statusCode).toBe(403);
    expect(old.json()).toMatchObject({ code: "sign_in_again" });
    expect((await pool.query(`SELECT 1 FROM auth."user" WHERE id = $1`, [userId])).rowCount).toBe(1);
    // Using the session doesn't make it recent: only signing in does.
    expect((await token(call, "w_leaving")).statusCode).toBe(200);
    expect((await call("POST", "/api/account/delete", {})).statusCode).toBe(403);
    expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
    const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
    expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
    expect((await call("GET", "/api/account/deletion")).json()).toMatchObject({ signInNeeded: false });
    const res = await call("POST", "/api/account/delete", {});
    expect(res.statusCode).toBe(200);
    expect((await pool.query(`SELECT 1 FROM auth."user" WHERE id = $1`, [userId])).rowCount).toBe(0);
    expect((await call("GET", "/api/account/deletion")).statusCode).toBe(401);
  });

  it("takes a workspace id of 200 characters, and refuses one of 201 without looking it up", async () => {
    const id = "w".repeat(200);
    await ensureWorkspaceOn(pool, id, "Long");
    const me = await signedIn("member", "Long", id);
    expect((await token(me.call, id)).statusCode).toBe(200);
    const res = await token(me.call, `${id}x`);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: `${WORKSPACE_HEADER} must name one workspace` });
  });

  it("reads the workspace header whatever its case, and refuses it sent twice", async () => {
    const me = await signedIn();
    expect((await me.call("POST", "/api/session/token", undefined, { "X-Workspace-Id": "w_studio" })).statusCode).toBe(200);
    const twice = await app.inject({ method: "POST", url: "/api/session/token", headers: { [WORKSPACE_HEADER]: ["w_studio", "w_other"] } });
    // Without a session it is a 401 first; signed in, two values are not one workspace.
    expect(twice.statusCode).toBe(401);
    const signed = await me.call("POST", "/api/session/token", undefined, { [WORKSPACE_HEADER]: ["w_studio", "w_studio"] as unknown as string });
    expect(signed.statusCode).toBe(400);
    expect(signed.json()).toEqual({ error: `${WORKSPACE_HEADER} must name one workspace` });
  });

  it("answers 400 for a header no browser would send, as an id outside printable ASCII arrives", async () => {
    const me = await signedIn();
    // Over HTTP, Node reads each byte of a header as one Latin-1 character, so "café" arrives as "cafÃ©".
    for (const bad of ["w_cafÃ©", "w\u00e9", "w\u00a0x"]) {
      const res = await token(me.call, bad);
      expect([bad, res.statusCode, res.json()]).toEqual([bad, 400, { error: `${WORKSPACE_HEADER} must name one workspace` }]);
    }
  });

  it("takes a one-character workspace id, and one of ASCII punctuation", async () => {
    for (const id of ["1", "w.a-b~c:d"]) {
      await ensureWorkspaceOn(pool, id, `Space ${id}`);
      const me = await signedIn("member", "Short", id);
      expect([id, (await token(me.call, id)).statusCode]).toEqual([id, 200]);
    }
  });

  it("keeps giving a token to an account made a guest between two requests", async () => {
    const me = await signedIn("member");
    expect((await token(me.call)).statusCode).toBe(200);
    await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = $1", [me.userId]);
    expect((await token(me.call)).statusCode).toBe(200);
  });

  it("gives a token for a Unicode name, and a new token each time it is asked", async () => {
    const me = await signedIn("member", "Zoë 李");
    const first = (await token(me.call)).json<{ token: string }>().token;
    expect(verifyToken(first, { secret: DEV_SECRET }).name).toBe("Zoë 李");
    await new Promise((r) => setTimeout(r, 1100));
    const second = (await token(me.call)).json<{ token: string }>().token;
    expect(second).not.toBe(first);
  });

  it("follows a removal at once: a token was given before it, none after", async () => {
    const me = await signedIn();
    expect((await token(me.call)).statusCode).toBe(200);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [me.userId]);
    expect((await token(me.call)).statusCode).toBe(404);
    await pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = $1", [me.userId]);
    expect((await token(me.call)).statusCode).toBe(200);
  });

  it("answers M1's routes 404 with an M1 cookie, and its unknown paths below /api/pages too", async () => {
    for (const [method, url, payload] of [...M1_ROUTES, ["GET", "/api/pages/p_1"] as const]) {
      const res = await app.inject({ method, url, headers: { cookie: `fw_session=${"A".repeat(43)}` }, ...(payload === undefined ? {} : { payload }) });
      expect([res.statusCode, url]).toEqual([404, url]);
    }
  });
});
