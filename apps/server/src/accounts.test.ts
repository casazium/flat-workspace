import { MAX_RELATIONS_PER_GUEST, MAX_WORKSPACES_PER_USER } from "@workspace/access";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import { AUDIENCE, DEV_POWERSYNC_SECRET, DEV_SECRET, POWERSYNC_AUDIENCE, verifyToken } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { redeem } from "./accounts.ts";
import { REQUESTS_PER_ADDRESS } from "./codes.ts";
import { buildApp, WORKSPACE_HEADER } from "./app.ts";
import { createInvite, revokeInvite } from "./invites.ts";
import { ensureWorkspaceOn } from "./plans/testing.ts";
import { INVITE_COOKIE } from "./better-auth.ts";
import { TERMS_CHANGED, TERMS_REQUIRED } from "./terms.ts";
import { memoryTransport, type Message } from "./mail.ts";
import { hashSecret, newSecret } from "./secrets.ts";

/**
 * M2 accounts through the API (docs/design/m2-sync.md, PR 5a): invites with roles, codes by mail, Better Auth's
 * session, memberships, and the hardening from decision 0018 and its addendum. Against a fresh Postgres database.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let app: FastifyInstance;
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  for (const [id, name] of [["w_one", "One"], ["w_two", "Two"], ["w_three", "Three"]] as const) await ensureWorkspaceOn(pool, id, name);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

// Better Auth limits code requests per address and sign-ins per IP, so each flow comes from its own address.
let ipCount = 0;
const nextIp = () => `10.0.${Math.floor(++ipCount / 250)}.${ipCount % 250}`;
let emailCount = 0;
const nextEmail = (prefix = "person") => `${prefix}${++emailCount}@example.test`;

/** A cookie jar for one browser. */
class Browser {
  readonly ip = nextIp();
  readonly jar = new Map<string, string>();
  readonly target: FastifyInstance;
  constructor(target: FastifyInstance = app) {
    this.target = target;
  }
  get cookie(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
  }
  keep(res: LightMyRequestResponse): LightMyRequestResponse {
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const [pair, ...attributes] = line.split(";");
      const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
      if (attributes.some((a) => /max-age=0$/i.test(a.trim())) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  async call(method: "GET" | "POST", url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const all: Record<string, string> = { "x-real-ip": this.ip, origin: ORIGIN, ...headers };
    if (this.jar.size > 0) all["cookie"] = this.cookie;
    return this.keep(await this.target.inject({ method, url, headers: all, ...(payload === undefined ? {} : { payload: payload as object }) }));
  }
}

const codesFor = (email: string): Message[] => mail.sent.filter((m) => m.to === email.toLowerCase());
const lastCode = (email: string): string => /is (\d{8})/.exec(codesFor(email).at(-1)?.text ?? "")?.[1] ?? "";

async function inviteSecret(workspace = "w_one", role: "owner" | "admin" | "member" | "guest" = "member", options: { maxUses?: number } = {}): Promise<{ id: string; secret: string }> {
  return createInvite(pool, workspace, { role, ...options });
}

/** Opens an invite, gets a code, signs in and joins: what the 5b screens will do. */
/** `name: null` redeems without one, as an account that already has a profile does. */
async function join(browser: Browser, email: string, invite: string, name: string | null = "Ada"): Promise<LightMyRequestResponse> {
  expect((await browser.call("POST", "/api/invites/start", { invite })).statusCode).toBe(200);
  await signIn(browser, email);
  return browser.call("POST", "/api/invites/redeem", name === null ? { terms: TERMS_VERSION } : { terms: TERMS_VERSION, name });
}

async function signIn(browser: Browser, email: string): Promise<LightMyRequestResponse> {
  const sent = await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  expect(sent.statusCode).toBe(200);
  const res = await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: lastCode(email) });
  expect(res.statusCode).toBe(200);
  return res;
}

const ws = (workspace: string) => ({ [WORKSPACE_HEADER]: workspace });

let opCount = 0;
/** One row write through the upload endpoint, as PowerSync's queue sends it; answers its status. */
async function upload(browser: Browser, op: "PUT" | "PATCH" | "DELETE", table: string, id: string, data?: Record<string, unknown>): Promise<string> {
  const res = await browser.call("POST", "/api/sync/upload", {
    installId: "accounts-test",
    ops: [{ op, table, id, ...(data === undefined ? {} : { data }), metadata: JSON.stringify({ opId: `op_${++opCount}`, createdAt: Date.now() }) }],
  });
  return res.json<{ results: Array<{ status: string }> }>().results[0]!.status;
}
const userId = async (browser: Browser) => (await browser.call("GET", "/api/account")).json<{ user: { id: string } }>().user.id;
const guestPages = async (user: string) =>
  (await pool.query<{ title: string }>("SELECT title FROM app.guest_page WHERE user_id = $1 ORDER BY title", [user])).rows.map((r) => r.title);

/** A workspace with an owner, a page "Shared" with a child "Inside", and "Unshared": what guest tests start from. */
async function guestWorkspace(id: string): Promise<{ owner: Browser; shared: string }> {
  await ensureWorkspaceOn(pool, id, id);
  const owner = new Browser();
  await join(owner, nextEmail("owner"), (await inviteSecret(id, "owner")).secret, "Olive");
  // Pages are written through the upload endpoint, as the app's queue writes them.
  const shared = `${id}_shared`;
  expect(await upload(owner, "PUT", "page", shared, { workspace_id: id, sort_key: "a", title: "Shared" })).toBe("applied");
  expect(await upload(owner, "PUT", "page", `${id}_inside`, { workspace_id: id, parent_id: shared, sort_key: "a", title: "Inside" })).toBe("applied");
  expect(await upload(owner, "PUT", "page", `${id}_unshared`, { workspace_id: id, sort_key: "b", title: "Unshared" })).toBe("applied");
  return { owner, shared };
}

/** Signs in by invite without joining, so a test can try the join itself. */
async function signedInByInvite(email: string, workspace = "w_one"): Promise<Browser> {
  const browser = new Browser();
  const { secret } = await inviteSecret(workspace, "member");
  expect((await browser.call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  await signIn(browser, email);
  return browser;
}
const acceptedVersions = async (email: string) =>
  (await pool.query<{ version: string }>(`SELECT t.version FROM meta.terms_acceptance t JOIN auth."user" u ON u.id = t.user_id WHERE u.email = $1 ORDER BY t.version`, [email])).rows.map((r) => r.version);

describe("positive", () => {
  it("records the beta terms accepted when joining, and says so on the account (decision 0107)", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    expect((await browser.call("GET", "/api/account")).json()).toMatchObject({ termsAccepted: false });
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "Terry" })).statusCode).toBe(200);
    expect(await acceptedVersions(email)).toEqual([TERMS_VERSION]);
    expect((await browser.call("GET", "/api/account")).json()).toMatchObject({ termsAccepted: true });
  });

  it("lets a member accept the terms in force on their own, and joins later without sending them again", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    const accepted = await browser.call("POST", "/api/terms/accept", { version: TERMS_VERSION });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ accepted: TERMS_VERSION });
    expect((await browser.call("POST", "/api/invites/redeem", { name: "Tess" })).statusCode).toBe(200);
    expect(await acceptedVersions(email)).toEqual([TERMS_VERSION]);
  });

  it("joins a workspace by invite: code by mail, an account, the role, and the name others see", async () => {
    const browser = new Browser();
    const email = nextEmail();
    const { secret } = await inviteSecret("w_one", "owner");
    const started = await browser.call("POST", "/api/invites/start", { invite: secret });
    expect(started.json()).toEqual({ workspace: { id: "w_one", name: "One" }, role: "owner" });
    expect(browser.jar.has(INVITE_COOKIE)).toBe(true);
    await signIn(browser, email);
    expect(codesFor(email)).toHaveLength(1);
    expect(codesFor(email)[0]!.subject).toMatch(/^Your Decklepad sign-in code: \d{8}$/);
    const joined = await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "  Ada Lovelace " });
    expect(joined.json()).toEqual({ workspace: { id: "w_one", name: "One" }, role: "owner" });
    expect(browser.jar.has(INVITE_COOKIE)).toBe(false);
    const me = (await browser.call("GET", "/api/account")).json<{ user: { id: string; email: string; name: string }; workspaces: unknown[] }>();
    expect(me).toMatchObject({
      user: { email, name: "Ada Lovelace" },
      workspaces: [{ id: "w_one", name: "One", role: "owner" }],
      // The app shows a star only where this is said (M1b PR 1).
      features: ["favorites", "rename", "workspaces"],
    });
  });

  it("joins a guest by invite: their profile, a sync token, and the pages shared with them", async () => {
    const { owner, shared } = await guestWorkspace("w_guests");
    const [gina, gus] = [new Browser(), new Browser()];
    expect((await join(gina, nextEmail("gina"), (await inviteSecret("w_guests", "guest")).secret, "Gina")).json()).toMatchObject({ role: "guest" });
    await join(gus, nextEmail("gus"), (await inviteSecret("w_guests", "guest")).secret, "Gus");
    const [ginaId, gusId] = [await userId(gina), await userId(gus)];
    expect(await upload(owner, "PUT", "page_share", `${ginaId}:${shared}`, { level: "view" })).toBe("applied");
    expect(await guestPages(ginaId)).toEqual(["Inside", "Shared"]);
    expect(await guestPages(gusId)).toEqual([]);
    expect((await gina.call("GET", "/api/account")).json()).toMatchObject({ user: { id: ginaId, name: "Gina" }, workspaces: [{ id: "w_guests", role: "guest" }] });
    const token = (await gina.call("POST", "/api/session/token", undefined, ws("w_guests"))).json<{ token: string }>().token;
    expect(verifyToken(token, { secret: DEV_SECRET })).toEqual(expect.objectContaining({ sub: ginaId, name: "Gina" }));
  });

  it("issues a PowerSync token naming only the account, with its own audience, to members and guests alike", async () => {
    await guestWorkspace("w_tokens");
    for (const role of ["member", "guest"] as const) {
      const browser = new Browser();
      await join(browser, nextEmail(role), (await inviteSecret("w_tokens", role)).secret, `Pat ${role}`);
      const res = await browser.call("POST", "/api/powersync/token");
      expect(res.statusCode).toBe(200);
      const { token, expiresAt } = res.json<{ token: string; expiresAt: string }>();
      const claims = verifyToken(token, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE });
      // Signed with PowerSync's own secret, not the one apps/sync holds (M7 PR 6f).
      expect(() => verifyToken(token, { secret: DEV_SECRET, audience: POWERSYNC_AUDIENCE })).toThrow("bad signature");
      expect(claims).toEqual(expect.objectContaining({ sub: await userId(browser), name: `Pat ${role}` }));
      expect(claims).not.toHaveProperty("ws");
      expect(Date.parse(expiresAt)).toBe(claims.exp * 1000);
      expect(() => verifyToken(token, { secret: DEV_SECRET, audience: AUDIENCE })).toThrow("wrong audience");
    }
  });

  it("lets an existing account sign in again and join a second workspace, with one account", async () => {
    const email = nextEmail();
    await join(new Browser(), email, (await inviteSecret("w_one")).secret);
    const later = new Browser();
    await signIn(later, email);
    expect((await later.call("GET", "/api/account")).json<{ workspaces: unknown[] }>().workspaces).toHaveLength(1);
    expect((await join(later, email, (await inviteSecret("w_three", "admin")).secret, null)).statusCode).toBe(200);
    const me = (await later.call("GET", "/api/account")).json<{ workspaces: Array<{ id: string; role: string }> }>();
    expect(me.workspaces.map((w) => [w.id, w.role])).toEqual([["w_one", "member"], ["w_three", "admin"]]);
    expect((await pool.query('SELECT count(*)::int AS n FROM auth."user" WHERE email = $1', [email])).rows[0].n).toBe(1);
  });

  it("lets owners invite anyone, and admins invite admins, members and guests", async () => {
    const owner = new Browser();
    await join(owner, nextEmail(), (await inviteSecret("w_three", "owner")).secret);
    for (const role of ["owner", "admin", "member", "guest"]) {
      const res = await owner.call("POST", "/api/invites", { role, days: 3, uses: 2 }, ws("w_three"));
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ invite: { role }, link: expect.stringMatching(new RegExp(`^${ORIGIN}/invite#[A-Za-z0-9_-]{43}$`)) });
    }
    const admin = new Browser();
    await join(admin, nextEmail(), (await inviteSecret("w_three", "admin")).secret);
    const made = (await admin.call("POST", "/api/invites", { role: "member" }, ws("w_three"))).json<{ link: string }>();
    const joiner = new Browser();
    expect((await join(joiner, nextEmail(), made.link.split("#")[1]!)).json()).toMatchObject({ role: "member" });
  });

  it("signs out through Better Auth, after which the account routes refuse the browser", async () => {
    const browser = new Browser();
    await join(browser, nextEmail(), (await inviteSecret()).secret);
    const out = await browser.call("POST", "/api/auth/sign-out");
    expect(out.statusCode).toBe(200);
    expect(out.json()).toEqual({ success: true });
    // The browser's HTTP cache for the site goes too, and nothing more (M7 PR 6d).
    expect(out.headers["clear-site-data"]).toBe('"cache"');
    expect((await browser.call("GET", "/api/account")).statusCode).toBe(401);
    // Nothing else clears it.
    expect((await browser.call("GET", "/api/health")).headers["clear-site-data"]).toBeUndefined();
  });

  it("signs in, and keeps addresses hashed and codes unreadable in the database (encrypted since M7 PR 6e)", async () => {
    const browser = new Browser();
    const email = nextEmail("hashed");
    await join(browser, email, (await inviteSecret()).secret);
    expect((await browser.call("GET", "/api/account")).json()).toMatchObject({ user: { email } });
    await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    const rows = (await pool.query<{ identifier: string; value: string }>("SELECT identifier, value FROM auth.verification")).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.identifier).not.toContain("@");
      expect(row.value).not.toContain(lastCode(email));
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM auth.rate_limit")).rows[0].n).toBeGreaterThan(0);
  });
});

describe("negative", () => {
  it("refuses a join without the beta terms accepted, and makes no membership (decision 0107)", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    const refused = await browser.call("POST", "/api/invites/redeem", { name: "Nora" });
    expect(refused.statusCode).toBe(428);
    expect(refused.json()).toEqual({ error: TERMS_REQUIRED });
    expect((await browser.call("GET", "/api/account")).json()).toMatchObject({ workspaces: [], termsAccepted: false });
    expect(await acceptedVersions(email)).toEqual([]);
  });

  it("refuses an earlier or malformed version of the terms, at the join and on their own", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    const old = await browser.call("POST", "/api/invites/redeem", { terms: "2000-01-01", name: "Otto" });
    expect(old.statusCode).toBe(409);
    expect(old.json()).toEqual({ error: TERMS_CHANGED });
    expect((await browser.call("POST", "/api/terms/accept", { version: "2000-01-01" })).statusCode).toBe(409);
    for (const version of ["yesterday!", "2026-02-30"]) expect((await browser.call("POST", "/api/terms/accept", { version })).statusCode).toBe(400);
    for (const body of [{}, { version: TERMS_VERSION, extra: 1 }, { version: 20261220 }]) expect((await browser.call("POST", "/api/terms/accept", body)).statusCode).toBe(400);
    expect(await acceptedVersions(email)).toEqual([]);
  });

  it("refuses to record terms for someone who isn't signed in", async () => {
    expect((await new Browser().call("POST", "/api/terms/accept", { version: TERMS_VERSION })).statusCode).toBe(401);
  });
  it("mails nothing to an address with no account and no invite, and answers exactly as for one with an account", async () => {
    const known = nextEmail();
    await join(new Browser(), known, (await inviteSecret()).secret);
    const browser = new Browser();
    const stranger = nextEmail("stranger");
    const before = mail.sent.length;
    const a = await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email: stranger, type: "sign-in" });
    const b = await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email: known, type: "sign-in" });
    expect([a.statusCode, a.body]).toEqual([b.statusCode, b.body]);
    expect(mail.sent.slice(before).map((m) => m.to)).toEqual([known]);
  });

  it("refuses to make an account without a pending invite, even with a valid code", async () => {
    const browser = new Browser();
    const email = nextEmail("nocookie");
    await browser.call("POST", "/api/invites/start", { invite: (await inviteSecret()).secret });
    await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    browser.jar.delete(INVITE_COOKIE);
    const res = await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: lastCode(email) });
    expect(res.statusCode).toBe(403);
    expect((await pool.query('SELECT 1 FROM auth."user" WHERE email = $1', [email])).rowCount).toBe(0);
  });

  it("refuses a wrong code, and still takes the right one after three wrong tries from other computers (M7 PR 6e)", async () => {
    const browser = new Browser();
    const email = nextEmail();
    await join(browser, email, (await inviteSecret()).secret);
    const again = new Browser();
    await again.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    const code = lastCode(email);
    const wrong = code === "00000000" ? "11111111" : "00000000";
    // Better Auth takes 3 code sign-ins a minute per client, so the tries come from three browsers.
    for (const tryer of [again, new Browser(), new Browser()]) expect((await tryer.call("POST", "/api/auth/sign-in/email-otp", { email, otp: wrong })).statusCode).toBe(400);
    expect((await new Browser().call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  });

  it("forwards only its own Better Auth routes: passwords, profile changes and linking are 404", async () => {
    const browser = new Browser();
    for (const path of ["/sign-up/email", "/sign-in/email", "/email-otp/reset-password", "/email-otp/request-password-reset", "/forget-password/email-otp", "/update-user", "/change-email", "/link-social", "/delete-user", "/callback/google"]) {
      expect((await browser.call("POST", `/api/auth${path}`, {})).statusCode).toBe(404);
    }
    // Google's callback is forwarded (PR 7), as a GET only, and no other provider's.
    for (const path of ["/callback/github", "/callback/apple", "/error", "/list-accounts"]) expect((await browser.call("GET", `/api/auth${path}`)).statusCode).toBe(404);
  });

  it("refuses other code types, unknown fields, malformed codes and form bodies before Better Auth sees them", async () => {
    const browser = new Browser();
    const email = nextEmail();
    for (const body of [
      { email, type: "forget-password" },
      { email, type: "email-verification" },
      { email, type: "sign-in", extra: 1 },
      { email },
    ]) {
      expect((await browser.call("POST", "/api/auth/email-otp/send-verification-otp", body)).statusCode).toBe(400);
    }
    for (const otp of ["1234567", "123456789", "abcdefgh"]) expect((await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp })).statusCode).toBe(400);
    expect((await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: "12345678", name: "Mallory", image: "x" })).statusCode).toBe(400);
    const form = await app.inject({ method: "POST", url: "/api/auth/sign-in/email-otp", headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": nextIp() }, payload: `email=${email}&otp=12345678` });
    expect(form.statusCode).toBe(415);
  });

  it("refuses a PowerSync token without a session, and to an account that hasn't joined a workspace", async () => {
    expect((await new Browser().call("POST", "/api/powersync/token")).statusCode).toBe(401);
    const browser = new Browser();
    const email = nextEmail("nameless");
    await browser.call("POST", "/api/invites/start", { invite: (await inviteSecret("w_one")).secret });
    await signIn(browser, email);
    const res = await browser.call("POST", "/api/powersync/token");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "join a workspace first" });
  });

  it("keeps invites closed to guests, whatever role they ask for", async () => {
    await guestWorkspace("w_closed");
    const guest = new Browser();
    await join(guest, nextEmail("guest"), (await inviteSecret("w_closed", "guest")).secret, "Gil");
    for (const role of ["guest", "member", "owner"]) {
      const res = await guest.call("POST", "/api/invites", { role }, ws("w_closed"));
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: role === "owner" ? "only owners can invite owners" : "only owners and admins can invite people" });
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM app.invite WHERE workspace_id = 'w_closed' AND role = 'guest'")).rows[0].n).toBe(1);
  });

  it("runs Better Auth's origin check: a cookie-carrying request from another origin is refused", async () => {
    const browser = new Browser();
    await join(browser, nextEmail(), (await inviteSecret()).secret);
    expect((await browser.call("POST", "/api/auth/sign-out", undefined, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await browser.call("GET", "/api/account")).statusCode).toBe(200);
  });

  it("refuses the account routes without a session, and workspaces the account isn't in", async () => {
    const stranger = new Browser();
    expect((await stranger.call("GET", "/api/account")).statusCode).toBe(401);
    expect((await stranger.call("POST", "/api/session/token", undefined, ws("w_one"))).statusCode).toBe(401);
    expect((await stranger.call("POST", "/api/invites", { role: "member" }, ws("w_one"))).statusCode).toBe(401);
    expect((await stranger.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "X" })).statusCode).toBe(401);
    const browser = new Browser();
    await join(browser, nextEmail(), (await inviteSecret("w_one")).secret);
    for (const workspace of ["w_two", "w_missing"]) {
      expect((await browser.call("POST", "/api/session/token", undefined, ws(workspace))).json()).toEqual({ error: "no such workspace" });
      expect((await browser.call("POST", "/api/invites", { role: "member" }, ws(workspace))).json()).toEqual({ error: "no such workspace" });
    }
    expect((await browser.call("POST", "/api/session/token", undefined, ws("has space"))).statusCode).toBe(400);
    expect((await browser.call("POST", "/api/invites", { role: "member" })).statusCode).toBe(400);
  });

  it("keeps invite rights to owners and admins, and owner invites to owners", async () => {
    const member = new Browser();
    await join(member, nextEmail(), (await inviteSecret("w_two", "member")).secret);
    expect((await member.call("POST", "/api/invites", { role: "member" }, ws("w_two"))).statusCode).toBe(403);
    const admin = new Browser();
    await join(admin, nextEmail(), (await inviteSecret("w_two", "admin")).secret);
    expect((await admin.call("POST", "/api/invites", { role: "owner" }, ws("w_two"))).json()).toEqual({ error: "only owners can invite owners" });
    const made = await admin.call("POST", "/api/invites", { role: "guest" }, ws("w_two"));
    expect(made.statusCode).toBe(201);
    // The invite records who made it, and the role it gives.
    expect((await pool.query("SELECT role, created_by FROM app.invite WHERE id = $1", [made.json().invite.id])).rows[0]).toEqual({ role: "guest", created_by: await userId(admin) });
    expect((await admin.call("POST", "/api/invites", { role: "member", days: 0 }, ws("w_two"))).statusCode).toBe(400);
    expect((await admin.call("POST", "/api/invites", { role: "member", note: "x" }, ws("w_two"))).statusCode).toBe(400);
  });

  it("can't hold an M1 invite any more, and M1's accept route is gone", async () => {
    const browser = new Browser();
    // M1's invites had no role; 0012 deleted them and requires one (M2 PR 13c).
    const secret = newSecret();
    await expect(pool.query("INSERT INTO app.invite (id, workspace_id, secret_hash, expires_at) VALUES ('inv_m1', 'w_one', $1, now() + interval '1 day')", [hashSecret(secret)])).rejects.toThrow(/null value in column "role"/);
    const res = await browser.call("POST", "/api/invites/start", { invite: secret });
    expect(res.statusCode).toBe(403);
    expect(browser.jar.has(INVITE_COOKIE)).toBe(false);
    expect((await browser.call("POST", "/api/invites/start", { invite: "not-a-secret" })).statusCode).toBe(403);
    const account = await inviteSecret();
    expect((await browser.call("POST", "/api/invites/accept", { invite: account.secret, name: "Ada" })).statusCode).toBe(404);
    expect((await pool.query("SELECT uses FROM app.invite WHERE id = $1", [account.id])).rows[0].uses).toBe(0);
  });

  it("tells a guest coming back that more is shared with them than a guest can have, and uses nothing of the invite", async () => {
    const { owner, shared } = await guestWorkspace("w_too_much");
    const gina = new Browser();
    await join(gina, nextEmail("gina"), (await inviteSecret("w_too_much", "guest")).secret, "Gina");
    const id = await userId(gina);
    expect(await upload(owner, "PUT", "page_share", `${id}:${shared}`, { level: "view" })).toBe("applied");
    expect(await upload(owner, "DELETE", "workspace_member", `${id}:w_too_much`)).toBe("applied");
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, kind, title, sort_key) VALUES ('d_too_much', 'w_too_much', $1, 'database', 'D', 'a')", [shared]);
    await pool.query(
      `INSERT INTO app.database_property (id, database_id, workspace_id, position, property)
       SELECT x.id, $1, $2, 'a', jsonb_build_object('id', x.id, 'name', 'R' || g, 'type', 'relation', 'targetDatabaseId', $1::text) FROM generate_series(1, $3::int) g, LATERAL (SELECT rpad('p_' || $1 || '_' || g, 22, '_') AS id) x`,
      ["d_too_much", "w_too_much", MAX_RELATIONS_PER_GUEST + 1],
    );
    const again = await inviteSecret("w_too_much", "guest");
    await gina.call("POST", "/api/invites/start", { invite: again.secret });
    const res = await gina.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION });
    expect([res.statusCode, res.json<{ error: string }>().error]).toEqual([
      409,
      `more is shared with you here than a guest can have (a guest would see ${MAX_RELATIONS_PER_GUEST + 1} relations between databases, deleted ones included; at most ${MAX_RELATIONS_PER_GUEST}); ask the person who invited you to share less`,
    ]);
    expect((await pool.query("SELECT uses FROM app.invite WHERE id = $1", [again.id])).rows[0].uses).toBe(0);
    expect(await guestPages(id)).toEqual([]);
  });

  it("refuses to redeem without a pending invite, or once the invite was revoked", async () => {
    const browser = new Browser();
    const email = nextEmail();
    await join(browser, email, (await inviteSecret()).secret);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).statusCode).toBe(403);
    const invite = await inviteSecret("w_two");
    await browser.call("POST", "/api/invites/start", { invite: invite.secret });
    await revokeInvite(pool, invite.id);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).json()).toEqual({ error: "this invite has expired or was already used; open the invite link again" });
  });

  it("asks for a name the first time, and refuses one that isn't visible text", async () => {
    const browser = new Browser();
    const invite = (await inviteSecret()).secret;
    expect((await join(browser, nextEmail(), invite, null)).json()).toEqual({ error: "choose the name others will see" });
    for (const name of ["   ", "Ada\u0007"]) expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name })).statusCode).toBe(400);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "Ada" })).statusCode).toBe(200);
  });

  it(`limits code requests to ${REQUESTS_PER_ADDRESS} an hour per address in all, whether or not it has an account`, async () => {
    const email = nextEmail("limited");
    const answers: number[] = [];
    for (let i = 0; i <= REQUESTS_PER_ADDRESS; i++) answers.push((await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode);
    expect(answers).toEqual([...Array(REQUESTS_PER_ADDRESS).fill(200), 429]);
    expect((await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email: email.toUpperCase(), type: "sign-in" })).statusCode).toBe(429);
    expect((await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email: nextEmail("other"), type: "sign-in" })).statusCode).toBe(200);
  });

  it("signs PowerSync's tokens with the secret it is given, and won't start in production without one (M7 PR 6f)", async () => {
    await guestWorkspace("w_ps_secret");
    const browser = new Browser();
    await join(browser, nextEmail("member"), (await inviteSecret("w_ps_secret", "member")).secret, "Pat");
    const own = buildApp({ pool, tokenSecret: DEV_SECRET, powersyncSecret: "q".repeat(40), production: false, publicUrl: ORIGIN, mail: memoryTransport() });
    try {
      const res = await new Browser(own).call("POST", "/api/powersync/token", undefined, { cookie: browser.cookie });
      expect(res.statusCode).toBe(200);
      const { token } = res.json<{ token: string }>();
      expect(verifyToken(token, { secret: "q".repeat(40), audience: POWERSYNC_AUDIENCE }).name).toBe("Pat");
      expect(() => verifyToken(token, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE })).toThrow("bad signature");
    } finally {
      await own.close();
    }
    expect(() => buildApp({ pool, tokenSecret: DEV_SECRET, production: true, publicUrl: "https://app.example.test", authSecret: "p".repeat(40), mail: memoryTransport() })).toThrow(
      "PowerSync's token secret is required in production",
    );
  });

  it("refuses a malformed client address everywhere, and a missing one in production", async () => {
    const browser = new Browser();
    for (const ip of ["not-an-ip", "10.0.0.1, 10.0.0.2"]) {
      expect((await browser.call("POST", "/api/auth/sign-out", undefined, { "x-real-ip": ip })).statusCode).toBe(400);
    }
    const prod = buildApp({ pool, tokenSecret: DEV_SECRET, powersyncSecret: "q".repeat(40), production: true, publicUrl: "https://app.example.test", authSecret: "p".repeat(40), mail: memoryTransport() });
    try {
      const res = await prod.inject({ method: "POST", url: "/api/auth/sign-out", headers: { origin: "https://app.example.test" } });
      expect(res.json()).toEqual({ error: "the client address header is missing; check the proxy's configuration" });
    } finally {
      await prod.close();
    }
  });
});

describe("edge cases", () => {
  it("keeps the first date when the terms are accepted again, at the join or on their own", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    expect((await browser.call("POST", "/api/terms/accept", { version: TERMS_VERSION })).statusCode).toBe(200);
    await pool.query(`UPDATE meta.terms_acceptance t SET accepted_at = '2026-01-01T00:00:00Z' FROM auth."user" u WHERE u.id = t.user_id AND u.email = $1`, [email]);
    expect((await browser.call("POST", "/api/terms/accept", { version: TERMS_VERSION })).statusCode).toBe(200);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "Eve" })).statusCode).toBe(200);
    const rows = await pool.query<{ at: Date }>(`SELECT t.accepted_at AS at FROM meta.terms_acceptance t JOIN auth."user" u ON u.id = t.user_id WHERE u.email = $1`, [email]);
    expect(rows.rows.map((r) => r.at.toISOString())).toEqual(["2026-01-01T00:00:00.000Z"]);
  });

  it("records an acceptance sent with a join even when the join itself fails, and the next try needs no terms", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    // No name yet, so the join is refused after the terms are recorded.
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).statusCode).toBe(400);
    expect(await acceptedVersions(email)).toEqual([TERMS_VERSION]);
    expect((await browser.call("POST", "/api/invites/redeem", { name: "Ian" })).statusCode).toBe(200);
  });

  it("deletes an account's acceptances with the account", async () => {
    const email = nextEmail();
    const browser = await signedInByInvite(email);
    expect((await browser.call("POST", "/api/terms/accept", { version: TERMS_VERSION })).statusCode).toBe(200);
    await pool.query(`DELETE FROM auth."user" WHERE email = $1`, [email]);
    expect(await acceptedVersions(email)).toEqual([]);
    expect((await pool.query(`SELECT 1 FROM meta.terms_acceptance t LEFT JOIN auth."user" u ON u.id = t.user_id WHERE u.id IS NULL`)).rowCount).toBe(0);
  });
  it("never extends a session, however late it's used: it ends 7 days after sign-in (M7 PR 6)", async () => {
    const browser = new Browser();
    const email = nextEmail("expiry");
    await join(browser, email, (await inviteSecret()).secret);
    const { rows } = await pool.query<{ id: string }>('SELECT s.id FROM auth."session" s JOIN auth."user" u ON u.id = s."userId" WHERE u.email = $1', [email]);
    expect(rows).toHaveLength(1);
    // As if signed in 6 days ago: a day past the age at which Better Auth would refresh it.
    const ends = new Date(Date.now() + 86_400_000);
    await pool.query('UPDATE auth."session" SET "expiresAt" = $2, "createdAt" = now() - interval \'6 days\', "updatedAt" = now() - interval \'6 days\' WHERE id = $1', [rows[0]!.id, ends]);
    expect((await browser.call("GET", "/api/account")).json()).toMatchObject({ user: { email } });
    const after = await pool.query<{ expiresAt: Date }>('SELECT "expiresAt" FROM auth."session" WHERE id = $1', [rows[0]!.id]);
    expect(after.rows[0]!.expiresAt.getTime()).toBe(ends.getTime());
  });

  it("still answers when mail can't be sent, and reports the failure", async () => {
    const failures: unknown[] = [];
    const broken = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail: { send: () => Promise.reject(new Error("down")) }, onMailError: (e) => failures.push(e) });
    try {
      const browser = new Browser(broken);
      await browser.call("POST", "/api/invites/start", { invite: (await inviteSecret()).secret });
      const res = await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email: nextEmail(), type: "sign-in" });
      expect(res.statusCode).toBe(200);
      await vi.waitFor(() => expect(failures).toHaveLength(1));
    } finally {
      await broken.close();
    }
  });

  it("answers every code request 503 when sign-in mail is off, and still serves sessions", async () => {
    const off = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail: null });
    try {
      const browser = new Browser(off);
      for (const email of [nextEmail(), nextEmail()]) {
        expect((await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).json()).toEqual({ error: "sign-in by code isn't set up on this server yet" });
      }
      // Sessions are still read: no session is a 401, not the 503 of codes.
      expect((await browser.call("GET", "/api/account")).statusCode).toBe(401);
    } finally {
      await off.close();
    }
  });

  it("sets Better Auth's session cookie httpOnly and Lax, with the __Secure- prefix in production, and the invite's with __Host- (M7 PR 6)", async () => {
    const browser = new Browser();
    const res = await join(browser, nextEmail(), (await inviteSecret()).secret);
    expect(res.statusCode).toBe(200);
    expect([...browser.jar.keys()]).toEqual(["better-auth.session_token"]);
    const prod = buildApp({ pool, tokenSecret: DEV_SECRET, powersyncSecret: "q".repeat(40), production: true, publicUrl: "https://app.example.test", authSecret: "p".repeat(40), mail });
    try {
      const secure = new Browser(prod);
      const email = nextEmail();
      const started = await secure.call("POST", "/api/invites/start", { invite: (await inviteSecret()).secret }, { origin: "https://app.example.test" });
      expect(secure.jar.has(INVITE_COOKIE)).toBe(false);
      expect(([] as string[]).concat(started.headers["set-cookie"] ?? [])).toEqual([expect.stringMatching(/^__Host-fw_invite=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/)]);
      await secure.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }, { origin: "https://app.example.test" });
      const signedIn = await secure.call("POST", "/api/auth/sign-in/email-otp", { email, otp: lastCode(email) }, { origin: "https://app.example.test" });
      const cookie = ([] as string[]).concat(signedIn.headers["set-cookie"] ?? []).find((c) => c.includes("session_token"))!;
      expect(cookie).toMatch(/^__Secure-better-auth\.session_token=.+; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      // Under the production cookie's name too (M7 PR 6b): signing in again ends the session the browser had, and
      // ending one's own session expires that cookie, Secure as it was set.
      const prodOrigin = { origin: "https://app.example.test" };
      const sessionCount = async () => Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM auth."session" s JOIN auth."user" u ON u.id = s."userId" WHERE u.email = $1', [email])).rows[0]!.n);
      expect(await sessionCount()).toBe(1);
      await secure.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }, prodOrigin);
      expect((await secure.call("POST", "/api/auth/sign-in/email-otp", { email, otp: lastCode(email) }, prodOrigin)).statusCode).toBe(200);
      expect(await sessionCount()).toBe(1);
      const ended = await secure.call("POST", "/api/account/sessions/end-all", { keepThis: false }, prodOrigin);
      expect(ended.json()).toEqual({ ended: 1 });
      expect(ended.headers["set-cookie"]).toBe("__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure");
    } finally {
      await prod.close();
    }
  });

  it("uses nothing when a current member redeems again, and can't redeem the same pending invite twice", async () => {
    const browser = new Browser();
    const email = nextEmail();
    const first = await inviteSecret("w_one", "admin", { maxUses: 5 });
    await join(browser, email, first.secret);
    const again = await inviteSecret("w_one", "member", { maxUses: 1 });
    await browser.call("POST", "/api/invites/start", { invite: again.secret });
    const cookie = browser.jar.get(INVITE_COOKIE);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).json()).toMatchObject({ role: "admin" });
    expect((await pool.query("SELECT uses FROM app.invite WHERE id = $1", [again.id])).rows[0].uses).toBe(0);
    browser.jar.set(INVITE_COOKIE, cookie!);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).statusCode).toBe(403);
  });

  it("lets only as many redeem as an invite has uses, even when more started", async () => {
    const invite = await inviteSecret("w_two", "member", { maxUses: 1 });
    const [a, b] = [new Browser(), new Browser()];
    for (const [browser, email] of [[a, nextEmail()], [b, nextEmail()]] as const) {
      await browser.call("POST", "/api/invites/start", { invite: invite.secret });
      await signIn(browser, email);
    }
    const results = await Promise.all([a.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "A" }), b.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "B" })]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
  });

  it("counts uses correctly when two redemptions read the invite before either writes", async () => {
    const invite = await inviteSecret("w_three", "member", { maxUses: 1 });
    const joiners: Array<{ cookie: string; id: string }> = [];
    for (const email of [nextEmail(), nextEmail()]) {
      const browser = new Browser();
      await browser.call("POST", "/api/invites/start", { invite: invite.secret });
      await signIn(browser, email);
      joiners.push({ cookie: browser.jar.get(INVITE_COOKIE)!, id: (await browser.call("GET", "/api/account")).json<{ user: { id: string } }>().user.id });
    }
    // Another connection holds the invite's row, so both redemptions get as far as they can and wait.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.invite WHERE id = $1 FOR UPDATE", [invite.id]);
      const results = joiners.map((j, i) => redeem(pool, j.cookie, j.id, `Racer ${i}`).then(() => "joined", (e: Error) => e.name));
      await vi.waitFor(async () => {
        const waiting = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        expect(waiting.rows[0]!.n).toBe(2);
      });
      await holder.query("COMMIT");
      expect((await Promise.all(results)).sort()).toEqual(["InviteError", "joined"]);
    } finally {
      holder.release();
    }
    expect((await pool.query("SELECT uses FROM app.invite WHERE id = $1", [invite.id])).rows[0].uses).toBe(1);
  });

  it("brings a removed member back with the new invite's role", async () => {
    const browser = new Browser();
    await join(browser, nextEmail(), (await inviteSecret("w_three", "admin")).secret);
    const id = (await browser.call("GET", "/api/account")).json<{ user: { id: string } }>().user.id;
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [id]);
    expect((await browser.call("POST", "/api/session/token", undefined, ws("w_three"))).statusCode).toBe(404);
    // Still signed in: open the new invite, then redeem.
    await browser.call("POST", "/api/invites/start", { invite: (await inviteSecret("w_three", "member")).secret });
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).json()).toMatchObject({ role: "member" });
    expect((await browser.call("POST", "/api/session/token", undefined, ws("w_three"))).statusCode).toBe(200);
  });

  it("gives a returning guest their kept shares' pages back, and a guest who returns as a member none", async () => {
    const { owner, shared } = await guestWorkspace("w_return");
    const guest = new Browser();
    await join(guest, nextEmail("back"), (await inviteSecret("w_return", "guest")).secret, "Bea");
    const id = await userId(guest);
    expect(await upload(owner, "PUT", "page_share", `${id}:${shared}`, { level: "edit" })).toBe("applied");
    expect(await upload(owner, "DELETE", "workspace_member", `${id}:w_return`)).toBe("applied");
    expect(await guestPages(id)).toEqual([]);
    expect((await pool.query("SELECT level FROM app.page_share WHERE user_id = $1", [id])).rows).toEqual([{ level: "edit" }]);
    // Invited back as a guest: the share was kept, so its pages come back, at its level, in the same transaction.
    await guest.call("POST", "/api/invites/start", { invite: (await inviteSecret("w_return", "guest")).secret });
    expect((await guest.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).statusCode).toBe(200);
    expect(await guestPages(id)).toEqual(["Inside", "Shared"]);
    expect((await pool.query("SELECT DISTINCT level FROM app.guest_page WHERE user_id = $1", [id])).rows).toEqual([{ level: "edit" }]);
    // Removed again and invited back as a member: members see pages through their role, so no guest rows.
    expect(await upload(owner, "DELETE", "workspace_member", `${id}:w_return`)).toBe("applied");
    await guest.call("POST", "/api/invites/start", { invite: (await inviteSecret("w_return", "member")).secret });
    expect((await guest.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).json()).toMatchObject({ role: "member" });
    expect(await guestPages(id)).toEqual([]);
    expect((await guest.call("POST", "/api/session/token", undefined, ws("w_return"))).statusCode).toBe(200);
  });

  it("still issues a PowerSync token after the account is removed from every workspace, for the device to empty itself", async () => {
    const browser = new Browser();
    await join(browser, nextEmail("leaver"), (await inviteSecret("w_two")).secret, "Lee");
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [await userId(browser)]);
    const res = await browser.call("POST", "/api/powersync/token");
    expect(res.statusCode).toBe(200);
    expect(verifyToken(res.json<{ token: string }>().token, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }).name).toBe("Lee");
  });

  it(`stops at ${MAX_WORKSPACES_PER_USER} workspaces per account`, async () => {
    const browser = new Browser();
    await join(browser, nextEmail(), (await inviteSecret("w_one")).secret);
    const id = (await browser.call("GET", "/api/account")).json<{ user: { id: string } }>().user.id;
    await pool.query(
      `WITH ws AS (INSERT INTO app.workspace (id, name) SELECT 'w_cap_' || g, 'Cap ' || g FROM generate_series(2, $1) g RETURNING id)
       INSERT INTO app.workspace_member (workspace_id, user_id, role) SELECT id, $2, 'member' FROM ws`,
      [MAX_WORKSPACES_PER_USER, id],
    );
    await browser.call("POST", "/api/invites/start", { invite: (await inviteSecret("w_two")).secret });
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION })).statusCode).toBe(409);
    await pool.query("DELETE FROM app.workspace WHERE id LIKE 'w_cap_%'");
  });

  it("treats addresses case-insensitively, and accepts a Unicode name", async () => {
    const email = nextEmail("Mixed").replace("mixed", "MiXeD");
    const browser = new Browser();
    expect((await join(browser, email, (await inviteSecret()).secret, "Zoë 李")).statusCode).toBe(200);
    expect((await browser.call("GET", "/api/account")).json()).toMatchObject({ user: { email: email.toLowerCase(), name: "Zoë 李" } });
  });

  it("forgets code requests after an hour", async () => {
    const email = nextEmail("hour");
    for (let i = 0; i < REQUESTS_PER_ADDRESS; i++) await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect((await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(429);
    await pool.query("UPDATE app.code_request SET requested_at = requested_at - interval '61 minutes'");
    expect((await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  });

  it("rolls back a failed redemption and leaves the pending invite usable", async () => {
    const browser = new Browser();
    const invite = await inviteSecret("w_one", "member", { maxUses: 1 });
    await browser.call("POST", "/api/invites/start", { invite: invite.secret });
    await signIn(browser, nextEmail());
    const id = (await browser.call("GET", "/api/account")).json<{ user: { id: string } }>().user.id;
    await expect(redeem(pool, browser.jar.get(INVITE_COOKIE), id, "x".repeat(101))).rejects.toThrow(RangeError);
    await expect(redeem(pool, browser.jar.get(INVITE_COOKIE), id)).rejects.toThrow("choose the name");
    expect((await pool.query("SELECT uses FROM app.invite WHERE id = $1", [invite.id])).rows[0].uses).toBe(0);
    expect((await browser.call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: "Ada" })).statusCode).toBe(200);
  });

  it("makes a workspace for someone who signed in but never joined one, after the terms and a name, and only where that's on", async () => {
    const { secret } = await inviteSecret("w_one");
    const ada = new Browser();
    expect((await ada.call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
    await signIn(ada, nextEmail());
    const id = `w_${"n".repeat(22)}`;
    const ask = (more: object = {}, browser = ada) => browser.call("POST", "/api/workspaces", { id, name: "Fresh", ...more });
    expect((await ask({}, new Browser())).statusCode).toBe(401);
    expect((await ask()).statusCode).toBe(428);
    expect((await ada.call("POST", "/api/terms/accept", { version: TERMS_VERSION })).statusCode).toBe(200);
    const nameless = await ask();
    expect([nameless.statusCode, nameless.json().error]).toEqual([400, "choose the name others will see"]);
    for (const bad of [{ name: 5 }, { id: "w_demo" }, { role: "owner" }]) expect((await ask({ displayName: "Ada", ...bad })).statusCode).toBe(400);
    const made = await ask({ displayName: "Ada" });
    expect([made.statusCode, made.json()]).toEqual([201, { workspace: { id, name: "Fresh" }, role: "owner" }]);
    expect((await ada.call("GET", "/api/account")).json()).toMatchObject({ user: { name: "Ada" }, workspaces: [{ id, name: "Fresh", role: "owner" }] });
    expect((await ada.call("POST", "/api/powersync/token", {})).statusCode).toBe(200);

    const off = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, newWorkspaces: false });
    const there = new Browser(off);
    for (const [name, value] of ada.jar) there.jar.set(name, value);
    expect((await there.call("POST", "/api/workspaces", { id: `w_${"m".repeat(22)}`, name: "No" })).statusCode).toBe(403);
    expect((await there.call("GET", "/api/account")).json().features).toEqual(["favorites", "rename"]);
    await off.close();
  });
});
