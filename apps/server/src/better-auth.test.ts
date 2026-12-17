import { testDatabase } from "@workspace/db/testing";
import { getMigrations } from "better-auth/db/migration";
import { afterAll, describe, expect, it } from "vitest";
import { authOptions, CODE_DIGITS, CODE_MINUTES, SESSION_DAYS, type AuthSettings } from "./better-auth.ts";
import { memoryTransport } from "./mail.ts";

/**
 * Better Auth's configuration (decision 0018 and its PR 5 addendum). Each test pins a choice that departs from a
 * default, so changing it fails here, and the schema test fails if Better Auth would change our committed tables.
 */
const db = await testDatabase();
afterAll(() => db.drop());

const mail = memoryTransport();
const settings: AuthSettings = { pool: db.pool, secret: "s".repeat(40), publicUrl: "https://app.example.test", production: true, ipHeader: "x-real-ip", mail };
const options = authOptions(settings);
const plugin = options.plugins[0]!;
type OtpOptions = { otpLength: number; expiresIn: number; allowedAttempts: number; storeOTP: string; sendVerificationOTP: (data: { email: string; otp: string; type: string }, ctx?: unknown) => Promise<void> };
const otp = (plugin as unknown as { options: OtpOptions }).options;
const before = options.databaseHooks.user.create.before;
const user = { id: "u1", email: "ada@example.test", name: "Mallory", image: "https://evil.example/x.png", emailVerified: true, createdAt: new Date(), updatedAt: new Date() };

describe("positive", () => {
  it("matches the committed migration: Better Auth would create, add and index nothing", async () => {
    const plan = await getMigrations(options);
    expect({ created: plan.toBeCreated, added: plan.toBeAdded, indexes: plan.toBeAddedIndexes, problems: plan.schemaProblems, unsafe: plan.unsafeChanges }).toEqual({
      created: [],
      added: [],
      indexes: [],
      problems: [],
      unsafe: [],
    });
  });

  it("pins the settings decision 0018 changes from Better Auth's defaults", () => {
    // M7 PR 6e: wrong codes are counted per client in app.ts, and a live code is reused, so it's stored encrypted.
    expect(otp).toMatchObject({ otpLength: CODE_DIGITS, expiresIn: CODE_MINUTES * 60, allowedAttempts: 30, resendStrategy: "reuse", storeOTP: { encrypt: expect.any(Function), decrypt: expect.any(Function) } });
    expect([CODE_DIGITS, CODE_MINUTES, SESSION_DAYS]).toEqual([8, 5, 7]);
    expect(options.rateLimit).toEqual({ enabled: true, storage: "database", modelName: "rate_limit" });
    expect(options.telemetry).toEqual({ enabled: false });
    expect(options.session.cookieCache).toEqual({ enabled: false });
    expect(options.verification).toEqual({ storeIdentifier: "hashed" });
    expect(options.emailAndPassword).toEqual({ enabled: false });
    expect(options.advanced).toMatchObject({ useSecureCookies: true, disableOriginCheck: false, ipAddress: { ipAddressHeaders: ["x-real-ip"], ipv6Subnet: 64 }, database: { validateSchema: false } });
    expect(options.trustedOrigins).toEqual(["https://app.example.test"]);
    expect(options.baseURL).toBe("https://app.example.test");
    expect(options.database.schemaName).toBe("auth");
    // Account linking (decision 0018): verified addresses on both sides, no trusted provider, no profile copied over.
    expect(options.account.accountLinking).toEqual({ enabled: true, requireLocalEmailVerified: true, trustedProviders: [], updateUserInfoOnLink: false });
    expect(options.onAPIError).toEqual({ errorURL: "https://app.example.test/" });
  });

  it("offers Google only with a client, choosing the account each time", () => {
    expect(options.socialProviders).toEqual({});
    const withGoogle = authOptions({ ...settings, google: { clientId: "1-x.apps.googleusercontent.com", clientSecret: "secret-value" } });
    expect(withGoogle.socialProviders).toEqual({ google: { clientId: "1-x.apps.googleusercontent.com", clientSecret: "secret-value", prompt: "select_account" } });
  });

  it("keeps no OAuth token on an account, made or updated", async () => {
    const account = { id: "a1", userId: "u1", providerId: "google", accountId: "g1", accessToken: "at", refreshToken: "rt", idToken: "it", accessTokenExpiresAt: new Date(), scope: "email" };
    const cleared = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };
    expect(await options.databaseHooks.account.create.before(account as never)).toEqual({ data: { ...account, ...cleared } });
    expect(await options.databaseHooks.account.update.before({ accessToken: "new" } as never)).toEqual({ data: cleared });
  });

  it("makes an account during a pending redemption, with the client's name and picture dropped", async () => {
    await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One') ON CONFLICT DO NOTHING");
    const { startRedemption } = await import("./accounts.ts");
    const { createInvite } = await import("./invites.ts");
    const invite = await createInvite(db.pool, "w1", { role: "member" });
    const started = await startRedemption(db.pool, invite.secret);
    const headers = new Headers({ cookie: `other=1; __Host-fw_invite=${started.secret}` });
    expect(await before(user, { headers } as never)).toEqual({ data: { ...user, name: "", image: null } });
    // Outside production the cookie has no prefix, since __Host- needs HTTPS (M7 PR 6).
    const dev = authOptions({ ...settings, production: false, publicUrl: "http://localhost:5173" });
    expect(await dev.databaseHooks.user.create.before(user, { headers: new Headers({ cookie: `fw_invite=${started.secret}` }) } as never)).toEqual({ data: { ...user, name: "", image: null } });
  });
});

describe("negative", () => {
  it("takes no invite cookie without the __Host- prefix in production, where another site could have set it (M7 PR 6)", async () => {
    await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One') ON CONFLICT DO NOTHING");
    const { startRedemption } = await import("./accounts.ts");
    const { createInvite } = await import("./invites.ts");
    const started = await startRedemption(db.pool, (await createInvite(db.pool, "w1", { role: "member" })).secret);
    for (const name of ["fw_invite", "__Secure-fw_invite", "__host-fw_invite"]) {
      await expect(before(user, { headers: new Headers({ cookie: `${name}=${started.secret}` }) } as never)).rejects.toMatchObject({ status: "FORBIDDEN" });
    }
  });

  it("refuses to make an account without a pending redemption, by any route", async () => {
    for (const ctx of [null, {}, { headers: new Headers() }, { headers: new Headers({ cookie: "fw_invite=not-a-secret" }) }, { request: new Request("https://x.test") }]) {
      await expect(before(user, ctx as never)).rejects.toMatchObject({ status: "FORBIDDEN" });
    }
  });

  it("mails no code of any other type, even during a redemption, and none to an unknown address without an invite", async () => {
    const { startRedemption } = await import("./accounts.ts");
    const { createInvite } = await import("./invites.ts");
    await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One') ON CONFLICT DO NOTHING");
    const started = await startRedemption(db.pool, (await createInvite(db.pool, "w1", { role: "member" })).secret);
    const ctx = { headers: new Headers({ cookie: `__Host-fw_invite=${started.secret}` }) };
    for (const type of ["email-verification", "forget-password", "change-email"]) await otp.sendVerificationOTP({ email: "ada@example.test", otp: "12345678", type }, ctx);
    await otp.sendVerificationOTP({ email: "stranger@example.test", otp: "12345678", type: "sign-in" }, null);
    expect(mail.sent).toEqual([]);
    await otp.sendVerificationOTP({ email: "ada@example.test", otp: "12345678", type: "sign-in" }, ctx);
    expect(mail.sent.map((m) => m.to)).toEqual(["ada@example.test"]);
  });
});

describe("edge cases", () => {
  it("leaves cookies unprefixed and insecure only outside production", () => {
    const dev = authOptions({ ...settings, production: false, publicUrl: "http://localhost:5173" });
    expect(dev.advanced.useSecureCookies).toBe(false);
    expect(dev.advanced.disableOriginCheck).toBe(false);
    expect(dev.rateLimit.enabled).toBe(true);
  });

  it("reads the redemption cookie from the request when the context has no headers", async () => {
    await expect(before(user, { request: new Request("https://x.test", { headers: { cookie: "fw_invite=x" } }) } as never)).rejects.toMatchObject({ status: "FORBIDDEN" });
  });
});
