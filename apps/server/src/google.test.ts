import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, GOOGLE_RETURN } from "./app.ts";
import { createInvite } from "./invites.ts";
import { ensureWorkspaceOn } from "./plans/testing.ts";
import { INVITE_REQUIRED } from "./better-auth.ts";
import { memoryTransport } from "./mail.ts";

/**
 * Google sign-in through the API (docs/design/m2-sync.md, "Accounts and tokens"; M2 PR 7), against a fake Google:
 * the authorization URL is read rather than followed, and Google's token endpoint is answered here. Sign-up stays
 * invite-only, an invite survives the round trip, accounts join only on verified addresses, and no Google token is kept.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:4320";
const GOOGLE = { clientId: "1234-test.apps.googleusercontent.com", clientSecret: "test-client-secret" };
const mail = memoryTransport();
let app: FastifyInstance;
let off: FastifyInstance;
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, google: GOOGLE });
  off = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail: null });
  await ensureWorkspaceOn(pool, "w_g", "Gee");
});
afterAll(async () => {
  await app.close();
  await off.close();
  await db.drop();
});

/** What the fake Google says about the person who signs in next, and what its token endpoint was sent. */
type Person = { sub: string; email: string; email_verified: boolean; name?: string; picture?: string };
let person: Person | null = null;
const tokenRequests: URLSearchParams[] = [];
const realFetch = globalThis.fetch;
const jwt = (claims: object) => [{ alg: "RS256", typ: "JWT" }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".c2lnbmF0dXJl";
vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://oauth2.googleapis.com/token")) return realFetch(input, init);
  const sent = new URLSearchParams(String(init?.body ?? ""));
  tokenRequests.push(sent);
  if (person === null || sent.get("code") !== "good-code") return Response.json({ error: "invalid_grant" }, { status: 400 });
  const now = Math.floor(Date.now() / 1000);
  const idToken = jwt({ iss: "https://accounts.google.com", aud: GOOGLE.clientId, iat: now, exp: now + 3600, ...person });
  return Response.json({ access_token: "google-access", refresh_token: "google-refresh", id_token: idToken, expires_in: 3599, token_type: "Bearer", scope: "openid email profile" });
});
afterEach(() => {
  person = null;
  tokenRequests.length = 0;
});

let n = 0;
const nextIp = () => `10.9.${Math.floor(++n / 250)}.${n % 250}`;
const nextEmail = (prefix: string) => `${prefix}${++n}@example.test`;

/** A cookie jar for one browser. */
class Browser {
  readonly ip = nextIp();
  readonly jar = new Map<string, string>();
  readonly target: FastifyInstance;
  constructor(target = app) {
    this.target = target;
  }
  keep(res: LightMyRequestResponse): LightMyRequestResponse {
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const [pair, ...attributes] = line.split(";");
      const name = pair!.slice(0, pair!.indexOf("="));
      const value = pair!.slice(pair!.indexOf("=") + 1);
      if (attributes.some((a) => /max-age=0$/i.test(a.trim())) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  async call(method: "GET" | "POST", url: string, payload?: unknown): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = { "x-real-ip": this.ip, origin: ORIGIN };
    if (this.jar.size > 0) headers["cookie"] = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    return this.keep(await this.target.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) }));
  }
  /** Starts Google sign-in; returns Google's authorization URL as the app would follow it. */
  async startGoogle(next: "workspace" | "invite" = "workspace"): Promise<URL> {
    const res = await this.call("POST", "/api/auth/sign-in/social", { provider: "google", next });
    expect(res.statusCode, res.body).toBe(200);
    return new URL(res.json<{ url: string }>().url);
  }
  /** Comes back from Google with this query; returns where the API sends the browser next. */
  async returnFromGoogle(query: Record<string, string>): Promise<URL> {
    const res = await this.call("GET", `/api/auth/callback/google?${new URLSearchParams(query)}`);
    expect(res.statusCode, res.body).toBe(302);
    return new URL(String(res.headers["location"]), ORIGIN);
  }
  /** The whole round trip, as `who`. */
  async googleSignIn(who: Person, next: "workspace" | "invite" = "workspace"): Promise<URL> {
    const url = await this.startGoogle(next);
    person = who;
    return this.returnFromGoogle({ code: "good-code", state: url.searchParams.get("state")!, scope: "email profile openid", authuser: "0", prompt: "consent" });
  }
}

/** An account made the usual way, by invite and emailed code; returns its email. */
async function codeAccount(name = "Ada"): Promise<string> {
  const email = nextEmail("code");
  const b = new Browser();
  const { secret } = await createInvite(pool, "w_g", { role: "member" });
  await b.call("POST", "/api/invites/start", { invite: secret });
  await b.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await b.call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await b.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name })).statusCode).toBe(200);
  return email;
}
const users = async (email: string) => (await pool.query(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows.length;
const googleAccounts = async (email: string) =>
  (
    await pool.query<{ accessToken: string | null; refreshToken: string | null; idToken: string | null; accountId: string }>(
      `SELECT a."accessToken", a."refreshToken", a."idToken", a."accountId" FROM auth.account a JOIN auth."user" u ON u.id = a."userId" WHERE u.email = $1 AND a."providerId" = 'google'`,
      [email],
    )
  ).rows;

describe("positive", () => {
  it("sends the browser to Google with our callback, PKCE and an account chooser", async () => {
    const url = await new Browser().startGoogle();
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe(GOOGLE.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("prompt")).toBe("select_account");
    expect(url.searchParams.get("scope")?.split(" ").sort()).toEqual(["email", "openid", "profile"]);
    expect(url.searchParams.get("state")).toMatch(/^\S{16,}$/);
  });

  it("signs an existing account in with Google on the same verified address, and keeps no Google token", async () => {
    const email = await codeAccount();
    const b = new Browser();
    const back = await b.googleSignIn({ sub: "g-existing", email, email_verified: true, name: "Not The Name" });
    expect(back.href).toBe(`${ORIGIN}${GOOGLE_RETURN.workspace}`);
    const me = await b.call("GET", "/api/account");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ user: { email, name: "Ada" } });
    expect(tokenRequests[0]!.get("client_secret")).toBe(GOOGLE.clientSecret);
    expect(tokenRequests[0]!.get("code_verifier")).toMatch(/^\S{43,}$/);
    expect(await googleAccounts(email)).toEqual([{ accessToken: null, refreshToken: null, idToken: null, accountId: "g-existing" }]);
  });

  it("makes an account for a new address while an invite is pending, and the invite survives the round trip", async () => {
    const b = new Browser();
    const { secret } = await createInvite(pool, "w_g", { role: "admin" });
    expect((await b.call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
    const email = nextEmail("google");
    const back = await b.googleSignIn({ sub: "g-new", email, email_verified: true, name: "Grace From Google", picture: "https://example.test/p.png" }, "invite");
    expect(back.href).toBe(`${ORIGIN}${GOOGLE_RETURN.invite}`);
    expect((await b.call("GET", "/api/invites/pending")).json()).toEqual({ workspace: { id: "w_g", name: "Gee" }, role: "admin" });
    // Google's name and picture aren't used: the name others see is chosen when joining.
    expect((await b.call("GET", "/api/account")).json()).toMatchObject({ user: { email, name: null } });
    const joined = await b.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "Grace" });
    expect(joined.json()).toEqual({ workspace: { id: "w_g", name: "Gee" }, role: "admin" });
    expect((await b.call("GET", "/api/invites/pending")).statusCode).toBe(403);
    const { rows } = await pool.query(`SELECT name, image FROM auth."user" WHERE email = $1`, [email]);
    expect(rows).toEqual([{ name: "", image: null }]);
  });

  it("says which ways to sign in this server offers", async () => {
    expect((await new Browser().call("GET", "/api/sign-in-methods")).json()).toEqual({ code: true, google: true });
    expect((await new Browser(off).call("GET", "/api/sign-in-methods")).json()).toEqual({ code: false, google: false });
  });
});

describe("negative", () => {
  it("refuses a new address without an invite, back at the app with a reason, and makes no account", async () => {
    const b = new Browser();
    const email = nextEmail("stranger");
    const back = await b.googleSignIn({ sub: "g-stranger", email, email_verified: true });
    expect(back.pathname).toBe("/");
    expect(back.searchParams.get("error")).toBe(INVITE_REQUIRED);
    expect(await users(email)).toBe(0);
    expect((await b.call("GET", "/api/account")).statusCode).toBe(401);
  });

  it("doesn't join an unverified Google address to the account that has it", async () => {
    const email = await codeAccount();
    const b = new Browser();
    const back = await b.googleSignIn({ sub: "g-unverified", email, email_verified: false });
    expect(back.searchParams.get("error")).toBe("account_not_linked");
    expect(await googleAccounts(email)).toEqual([]);
    expect((await b.call("GET", "/api/account")).statusCode).toBe(401);
  });

  it("refuses a callback from another browser, a code Google won't exchange, and Google's own refusal", async () => {
    const started = new Browser();
    const url = await started.startGoogle();
    person = { sub: "g-x", email: nextEmail("x"), email_verified: true };
    // Another browser has no state cookie.
    const elsewhere = await new Browser().returnFromGoogle({ code: "good-code", state: url.searchParams.get("state")! });
    expect(elsewhere.searchParams.get("error")).toBe("state_mismatch");
    const badCode = await started.returnFromGoogle({ code: "bad-code", state: url.searchParams.get("state")! });
    expect(badCode.searchParams.get("error")).not.toBeNull();
    const again = new Browser();
    const second = await again.startGoogle();
    const denied = await again.returnFromGoogle({ error: "access_denied", state: second.searchParams.get("state")! });
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect((await again.call("GET", "/api/account")).statusCode).toBe(401);
  });

  it("refuses a return address, an ID token or another provider from the app, and Google when it's off", async () => {
    const b = new Browser();
    for (const body of [
      { provider: "google", next: "workspace", callbackURL: "https://evil.example/" },
      { provider: "google", next: "https://evil.example/" },
      { provider: "github", next: "workspace" },
      { provider: "google", next: "workspace", idToken: { token: "x" } },
      { provider: "google" },
    ]) {
      expect((await b.call("POST", "/api/auth/sign-in/social", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const o = new Browser(off);
    expect((await o.call("POST", "/api/auth/sign-in/social", { provider: "google", next: "workspace" })).statusCode).toBe(503);
    expect((await o.call("GET", "/api/auth/callback/google?code=x&state=y")).statusCode).toBe(503);
  });
});

describe("edge cases", () => {
  it("ends the session the browser had when it signs in with Google again, but not when Google sign-in fails (M7 PR 6b)", async () => {
    const email = await codeAccount();
    const b = new Browser();
    await b.googleSignIn({ sub: "g-resign", email, email_verified: true });
    const copy = () => {
      const c = new Browser();
      for (const [k, v] of b.jar) c.jar.set(k, v);
      return c;
    };
    const first = copy();
    expect((await first.call("GET", "/api/account")).statusCode).toBe(200);
    // A failed sign-in redirects as a good one does, and ends nothing.
    const refused = await b.googleSignIn({ sub: "g-nobody", email: nextEmail("stranger"), email_verified: true });
    expect(refused.searchParams.get("error")).toBe(INVITE_REQUIRED);
    expect((await first.call("GET", "/api/account")).statusCode).toBe(200);
    await b.googleSignIn({ sub: "g-resign", email, email_verified: true });
    expect((await first.call("GET", "/api/account")).statusCode).toBe(401);
    expect((await b.call("GET", "/api/account")).json()).toMatchObject({ user: { email } });
  });

  it("signs in again with the same Google account, still keeping no token", async () => {
    const email = await codeAccount();
    const who = { sub: "g-again", email, email_verified: true };
    await new Browser().googleSignIn(who);
    const b = new Browser();
    await b.googleSignIn(who);
    expect((await b.call("GET", "/api/account")).statusCode).toBe(200);
    expect(await googleAccounts(email)).toEqual([{ accessToken: null, refreshToken: null, idToken: null, accountId: "g-again" }]);
  });

  it("matches the address whatever its case, and uses a state only once", async () => {
    const email = await codeAccount();
    const b = new Browser();
    const url = await b.startGoogle();
    person = { sub: "g-case", email: email.toUpperCase(), email_verified: true };
    const state = url.searchParams.get("state")!;
    expect((await b.returnFromGoogle({ code: "good-code", state })).searchParams.get("error")).toBeNull();
    expect((await b.call("GET", "/api/account")).json()).toMatchObject({ user: { email } });
    // The same state again, as a replayed callback would send it.
    const replay = await b.returnFromGoogle({ code: "good-code", state });
    expect(replay.searchParams.get("error")).toBe("state_mismatch");
  });

  it("has no pending invite to show when none was started, or after it expired", async () => {
    const b = new Browser();
    expect((await b.call("GET", "/api/invites/pending")).statusCode).toBe(403);
    const { secret } = await createInvite(pool, "w_g", { role: "member" });
    await b.call("POST", "/api/invites/start", { invite: secret });
    expect((await b.call("GET", "/api/invites/pending")).statusCode).toBe(200);
    await pool.query("UPDATE app.invite_redemption SET expires_at = now() - interval '1 second'");
    expect((await b.call("GET", "/api/invites/pending")).statusCode).toBe(403);
  });
});
