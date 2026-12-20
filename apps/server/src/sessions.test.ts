import { ACCESS_CHANNEL, notifyAccess, parseNotice, type AccessNotice } from "@workspace/db";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET, verifyToken } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, WORKSPACE_HEADER } from "./app.ts";
import { createInvite } from "./invites.ts";
import { memoryTransport } from "./mail.ts";
import { ensureWorkspaceOn } from "./plans/testing.ts";
import { describeBrowser, endSessionsOf, type SessionView } from "./sessions.ts";

/**
 * Where someone is signed in (M7 PR 6b; docs/design/m7-6b-sessions.md): the list, ending sessions, signing in again
 * ending the session the browser had, and the access notices that tell apps/sync. Against a fresh Postgres database.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let app: FastifyInstance;
const notices: AccessNotice[] = [];
const listener = await pool.connect();
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  await ensureWorkspaceOn(pool, "w_s", "Sessions");
  listener.on("notification", (n) => {
    const notice = parseNotice(n.payload);
    if (notice !== null) notices.push(notice);
  });
  await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
});
afterAll(async () => {
  listener.release();
  await app.close();
  await db.drop();
});

let ipCount = 0;
let emailCount = 0;
const nextEmail = () => `session${++emailCount}@example.test`;
const FIREFOX_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:133.0) Gecko/20100101 Firefox/133.0";
const CHROME_ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

class Browser {
  readonly ip = `10.7.${Math.floor(++ipCount / 250)}.${ipCount % 250}`;
  readonly jar = new Map<string, string>();
  readonly agent: string;
  constructor(agent = FIREFOX_MAC) {
    this.agent = agent;
  }
  get cookie(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
  }
  async call(method: "GET" | "POST" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const all: Record<string, string> = { "x-real-ip": this.ip, origin: ORIGIN, "user-agent": this.agent, ...headers };
    if (this.jar.size > 0) all["cookie"] = this.cookie;
    const res = await app.inject({ method, url, headers: all, ...(payload === undefined ? {} : { payload: payload as object }) });
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const [pair, ...attributes] = line.split(";");
      const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
      if (attributes.some((a) => /max-age=0$/i.test(a.trim())) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  sessions = async () => (await this.call("GET", "/api/account/sessions")).json<{ sessions: SessionView[] }>().sessions;
  signedIn = async () => (await this.call("GET", "/api/account")).statusCode === 200;
}

const lastCode = (email: string) => /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)?.text ?? "")?.[1] ?? "";

async function signIn(browser: Browser, email: string): Promise<LightMyRequestResponse> {
  expect((await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const res = await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: lastCode(email) });
  expect(res.statusCode).toBe(200);
  return res;
}

/** A new account in w_s, signed in on `browser`. */
async function person(browser = new Browser()): Promise<{ browser: Browser; email: string; id: string }> {
  const email = nextEmail();
  const invite = await createInvite(pool, "w_s", { role: "member" });
  expect((await browser.call("POST", "/api/invites/start", { invite: invite.secret })).statusCode).toBe(200);
  await signIn(browser, email);
  expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "Sam" })).statusCode).toBe(200);
  const id = (await browser.call("GET", "/api/account")).json<{ user: { id: string } }>().user.id;
  return { browser, email, id };
}

/** Waits for a notice naming this account, and forgets notices so far. */
async function noticeFor(userId: string): Promise<void> {
  await vi.waitFor(() => expect(notices.some((n) => "users" in n && n.users.includes(userId))).toBe(true));
  notices.length = 0;
}

describe("positive", () => {
  it("lists the account's own live sessions, newest first, saying which is this one, with no token or address", async () => {
    const { browser, email } = await person();
    const phone = new Browser(CHROME_ANDROID);
    await signIn(phone, email);
    const list = await phone.sessions();
    expect(list.map((s) => [s.browser, s.current])).toEqual([
      ["Chrome on Android", true],
      ["Firefox on macOS", false],
    ]);
    for (const s of list) {
      expect(Object.keys(s).sort()).toEqual(["browser", "current", "endsAt", "id", "startedAt"]);
      expect(Date.parse(s.endsAt) - Date.parse(s.startedAt)).toBeGreaterThan(6.9 * 86_400_000);
    }
    expect((await browser.sessions()).map((s) => s.current)).toEqual([false, true]);
  });

  it("ends another of one's sessions: that browser is signed out and apps/sync is told", async () => {
    const { browser, email, id } = await person();
    const laptop = new Browser();
    await signIn(laptop, email);
    notices.length = 0;
    const other = (await browser.sessions()).find((s) => !s.current)!;
    const res = await browser.call("DELETE", `/api/account/sessions/${other.id}`);
    expect(res.statusCode).toBe(204);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["clear-site-data"]).toBeUndefined();
    await noticeFor(id);
    expect(await laptop.signedIn()).toBe(false);
    expect(await browser.signedIn()).toBe(true);
  });

  it("signs out everywhere else, or everywhere", async () => {
    const { browser, email, id } = await person();
    const others = [new Browser(), new Browser()];
    for (const b of others) await signIn(b, email);
    expect(await browser.sessions()).toHaveLength(3);
    const kept = await browser.call("POST", "/api/account/sessions/end-all", { keepThis: true });
    expect(kept.json()).toEqual({ ended: 2 });
    expect(kept.headers["clear-site-data"]).toBeUndefined();
    await noticeFor(id);
    expect(await Promise.all(others.map((b) => b.signedIn()))).toEqual([false, false]);
    expect(await browser.sessions()).toHaveLength(1);
    const all = await browser.call("POST", "/api/account/sessions/end-all", { keepThis: false });
    expect(all.json()).toEqual({ ended: 1 });
    // This browser's own session ended: its HTTP cache goes too (M7 PR 6d).
    expect(all.headers["clear-site-data"]).toBe('"cache"');
    await noticeFor(id);
    expect(await browser.signedIn()).toBe(false);
  });

  it("ends the session a browser had when it signs in again, so a copy of the old cookie stops working", async () => {
    const { browser, email, id } = await person();
    const copy = new Browser();
    for (const [k, v] of browser.jar) copy.jar.set(k, v);
    expect(await copy.signedIn()).toBe(true);
    notices.length = 0;
    await signIn(browser, email);
    await noticeFor(id);
    expect(await copy.signedIn()).toBe(false);
    expect(await browser.signedIn()).toBe(true);
    expect(await browser.sessions()).toHaveLength(1);
  });

  it("tells apps/sync when someone signs out, and gives sync tokens the session they came from", async () => {
    const { browser, id } = await person();
    const current = (await browser.sessions())[0]!;
    const token = (await browser.call("POST", "/api/session/token", undefined, { [WORKSPACE_HEADER]: "w_s" })).json<{ token: string }>().token;
    expect(verifyToken(token, { secret: DEV_SECRET }).sid).toBe(current.id);
    notices.length = 0;
    expect((await browser.call("POST", "/api/auth/sign-out")).statusCode).toBe(200);
    await noticeFor(id);
    expect(await browser.signedIn()).toBe(false);
  });

  it("names browsers people know", () => {
    expect(describeBrowser(FIREFOX_MAC)).toBe("Firefox on macOS");
    expect(describeBrowser(CHROME_ANDROID)).toBe("Chrome on Android");
    expect(describeBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")).toBe("Safari on iPhone");
    expect(describeBrowser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")).toBe("Edge on Windows");
  });
});

describe("negative", () => {
  it("won't end another account's session, which answers as a missing one", async () => {
    const a = await person();
    const b = await person();
    const theirs = (await b.browser.sessions())[0]!;
    for (const id of [theirs.id, "s_missing", "a b"]) expect((await a.browser.call("DELETE", `/api/account/sessions/${encodeURIComponent(id)}`)).statusCode).toBe(404);
    expect(await b.browser.signedIn()).toBe(true);
  });

  it("answers 401 to all of it without a session, and 400 to a malformed request", async () => {
    const stranger = new Browser();
    expect((await stranger.call("GET", "/api/account/sessions")).statusCode).toBe(401);
    expect((await stranger.call("DELETE", "/api/account/sessions/s_1")).statusCode).toBe(401);
    expect((await stranger.call("POST", "/api/account/sessions/end-all", { keepThis: true })).statusCode).toBe(401);
    const { browser } = await person();
    for (const body of [{}, { keepThis: "yes" }, { keepThis: true, extra: 1 }]) {
      expect((await browser.call("POST", "/api/account/sessions/end-all", body)).statusCode).toBe(400);
    }
    // Fastify's router refuses a path parameter over 100 characters before the route runs.
    expect((await browser.call("DELETE", `/api/account/sessions/${"x".repeat(101)}`)).statusCode).toBe(414);
    expect(await browser.signedIn()).toBe(true);
  });

  it("ends nothing when a sign-in comes with a forged cookie, or none", async () => {
    const victim = await person();
    const forged = new Browser();
    const [name, value] = [...victim.browser.jar][0]!;
    const [token] = decodeURIComponent(value).split(".");
    forged.jar.set(name, encodeURIComponent(`${token}.${"A".repeat(43)}=`));
    expect(await forged.signedIn()).toBe(false);
    await signIn(forged, victim.email);
    expect(await victim.browser.signedIn()).toBe(true);
    expect(await forged.signedIn()).toBe(true);
  });

  it("ends nothing when a signed-in browser types a wrong code, as in the fresh sign-in before deleting an account", async () => {
    const { browser, email } = await person();
    const before = (await browser.sessions())[0]!;
    expect((await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
    const wrong = lastCode(email) === "00000000" ? "11111111" : "00000000";
    expect((await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: wrong })).statusCode).toBe(400);
    expect((await browser.sessions()).map((s) => s.id)).toEqual([before.id]);
  });

  it("still signs in when ending the old session fails, and logs it", async () => {
    const { browser, email } = await person();
    const old = (await browser.sessions())[0]!;
    const realQuery = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((sql: unknown, ...rest: unknown[]) => {
      if (typeof sql === "string" && sql.startsWith('DELETE FROM auth."session" WHERE id = $1 AND "userId" = $2')) return Promise.reject(new Error("database down"));
      return (realQuery as (...a: unknown[]) => unknown)(sql, ...rest);
    }) as typeof pool.query);
    try {
      expect((await signIn(browser, email)).json()).toEqual({});
    } finally {
      spy.mockRestore();
    }
    expect(await browser.signedIn()).toBe(true);
    expect((await browser.sessions()).map((s) => s.id)).toContain(old.id);
  });

  it("forwards no get-session, and answers a code sign-in without the session's token", async () => {
    const { browser, email } = await person();
    expect((await browser.call("GET", "/api/auth/get-session")).statusCode).toBe(404);
    expect((await signIn(browser, email)).json()).toEqual({});
  });
});

describe("edge cases", () => {
  it("expires this browser's cookie when its own session is ended from the list", async () => {
    const { browser } = await person();
    const mine = (await browser.sessions())[0]!;
    const res = await browser.call("DELETE", `/api/account/sessions/${mine.id}`);
    expect(res.statusCode).toBe(204);
    expect(String(res.headers["set-cookie"])).toMatch(/^better-auth\.session_token=; Max-Age=0; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(res.headers["clear-site-data"]).toBe('"cache"');
    expect(await browser.signedIn()).toBe(false);
  });

  it("lists no expired session, and ending everywhere else with none to end sends no notice", async () => {
    const { browser, email, id } = await person();
    const old = new Browser();
    await signIn(old, email);
    await pool.query('UPDATE auth."session" SET "expiresAt" = now() - interval \'1 second\' WHERE "userId" = $1 AND "userAgent" = $2 AND id <> $3', [id, FIREFOX_MAC, (await browser.sessions()).find((s) => s.current)!.id]);
    expect(await browser.sessions()).toHaveLength(1);
    await pool.query('DELETE FROM auth."session" WHERE "userId" = $1 AND "expiresAt" < now()', [id]);
    notices.length = 0;
    expect((await browser.call("POST", "/api/account/sessions/end-all", { keepThis: true })).json()).toEqual({ ended: 0 });
    // A notice sent after it arrives after any it sent: then only that one is there.
    await notifyAccess(pool, { users: ["u_sentinel"] });
    await vi.waitFor(() => expect(notices).toEqual([{ users: ["u_sentinel"] }]));
  });

  it("signing in as someone else from a browser ends the first account's session there", async () => {
    const first = await person();
    const second = await person(new Browser());
    const before = (await first.browser.sessions())[0]!;
    await signIn(first.browser, second.email);
    const left = await pool.query('SELECT 1 FROM auth."session" WHERE id = $1', [before.id]);
    expect(left.rowCount).toBe(0);
    expect((await first.browser.call("GET", "/api/account")).json()).toMatchObject({ user: { email: second.email } });
  });

  it("says only 'A browser' for an agent it doesn't know, an empty one or a very long one", () => {
    expect(describeBrowser(null)).toBe("A browser");
    expect(describeBrowser("")).toBe("A browser");
    expect(describeBrowser("curl/8.7.1")).toBe("A browser");
    expect(describeBrowser("Something (Linux) Ünïcode/1")).toBe("A browser on Linux");
    expect(describeBrowser(`${"x".repeat(5000)} Firefox/1`)).toBe("A browser");
  });

  // Last: it ends every session in this file's database.
  it("lets the operator end one account's sessions, by address in any case, or everyone's", async () => {
    const a = await person();
    const b = await person();
    await signIn(new Browser(), a.email);
    notices.length = 0;
    expect(await endSessionsOf(pool, `  ${a.email.toUpperCase()} `)).toEqual({ sessions: 2, accounts: 1 });
    await noticeFor(a.id);
    expect(await a.browser.signedIn()).toBe(false);
    expect(await b.browser.signedIn()).toBe(true);
    expect(await endSessionsOf(pool, "nobody@example.test")).toEqual({ sessions: 0, accounts: 0 });
    const all = await endSessionsOf(pool, null);
    expect(all.sessions).toBeGreaterThanOrEqual(1);
    expect(await b.browser.signedIn()).toBe(false);
    expect(await endSessionsOf(pool, null)).toEqual({ sessions: 0, accounts: 0 });
  });

});
