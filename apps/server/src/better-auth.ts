import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import { Kysely, PostgresDialect } from "kysely";
import type pg from "pg";
import { hasAccount, pendingRedemption } from "./accounts.ts";
import { cookieValue } from "./cookies.ts";
import type { GoogleConfig } from "./config.ts";
import { clientKey, CODE_LIFE_MINUTES, codeCipher, codeLimits, type CodeLimits } from "./codes.ts";
import { signInCode, type Transport } from "./mail.ts";

/**
 * Better Auth, configured as decision 0018 and its PR 5 addendum set (docs/design/m2-sync.md, "Accounts and tokens").
 * Each setting that departs from Better Auth's default says why. `apps/server` forwards only the routes in
 * AUTH_ROUTES to it (app.ts), so the rest of its endpoints, password ones included, can't be reached.
 */
export const BASE_PATH = "/api/auth";
/** The cookie holding a pending invite redemption's secret (accounts.ts). Lax, so it survives Google's redirect (PR 7). */
export const INVITE_COOKIE = "fw_invite";
/**
 * Its name in production (M7 PR 6): __Host- means a browser takes it only from this origin over HTTPS, with Path=/ and
 * no Domain, so a sibling subdomain or a plain-HTTP response can't plant an invite of its own for someone to join.
 */
export const inviteCookieName = (production: boolean): string => (production ? `__Host-${INVITE_COOKIE}` : INVITE_COOKIE);
export const CODE_DIGITS = 8;
export const CODE_MINUTES = 5;
export const SESSION_DAYS = 7;
/** The code a refused sign-up carries, so the Google callback can say why (it redirects with `?error=<code>`). */
export const INVITE_REQUIRED = "invite_required";

export type AuthSettings = {
  pool: pg.Pool;
  secret: string;
  /** The public origin, e.g. https://app.example.com. Request URLs come from it, never from the Host header. */
  publicUrl: string;
  production: boolean;
  /** The one header, set by the proxy from the connection, that holds the client's address. */
  ipHeader: string;
  mail: Transport;
  /** Google sign-in's client, or null without it (M2 PR 7). */
  google?: GoogleConfig | null;
  /** Called when a code can't be mailed. The request still succeeds, so the answer reveals nothing about the address. */
  onMailError?: (error: unknown) => void;
  /** How codes are counted (M7 PR 6e); made from the pool and secret when not given. */
  codes?: CodeLimits;
};

const NO_TOKENS = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };

export function authOptions(settings: AuthSettings) {
  const { pool, secret, publicUrl, production, ipHeader, mail } = settings;
  const google = settings.google ?? null;
  const onMailError = settings.onMailError ?? ((error) => console.error("server: couldn't mail a sign-in code", error));
  const codes = settings.codes ?? codeLimits(pool, secret);
  const pending = (ctx: { headers?: Headers | undefined; request?: Request | undefined } | null | undefined) =>
    pendingRedemption(pool, cookieValue((ctx?.headers ?? ctx?.request?.headers)?.get("cookie") ?? undefined, inviteCookieName(production)));
  /** The client a request came from, as app.ts counts it; app.ts has already refused a missing or malformed address. */
  const clientOf = (ctx: { headers?: Headers | undefined; request?: Request | undefined } | null | undefined) =>
    clientKey((ctx?.headers ?? ctx?.request?.headers)?.get(ipHeader)?.trim() || "local");
  return {
    appName: "flat-workspace",
    baseURL: publicUrl,
    basePath: BASE_PATH,
    secret,
    // Only the public origin; the BETTER_AUTH_* variables that would add to it are refused at start (config.ts).
    trustedOrigins: [publicUrl],
    database: {
      db: new Kysely({ dialect: new PostgresDialect({ pool }) }),
      type: "postgres",
      casing: "snake",
      transaction: true,
      schemaName: "auth",
    },
    // No passwords (the plan). The password routes are also never forwarded (app.ts).
    emailAndPassword: { enabled: false },
    // Google (M2 PR 7). Its callback creates an account only through the user hook below, so sign-up stays invite-only.
    // "select_account" lets someone with several Google accounts choose, instead of being signed in as the last one.
    socialProviders: google === null ? {} : { google: { clientId: google.clientId, clientSecret: google.clientSecret, prompt: "select_account" } },
    account: {
      // Stated, though they are the defaults: a Google account joins an existing account only when both addresses are
      // verified, and no provider is trusted to skip that (decision 0018, GHSA-g38m-r43w-p2q7).
      accountLinking: { enabled: true, requireLocalEmailVerified: true, trustedProviders: [], updateUserInfoOnLink: false },
    },
    // Errors Better Auth can't send to the sign-in's own error address (a callback without valid state) go to the app,
    // which reads `?error=`. Its default, /api/auth/error, isn't a route the API forwards.
    onAPIError: { errorURL: `${publicUrl}/` },
    session: {
      expiresIn: SESSION_DAYS * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      // Never extended (M7 PR 6): get-session would otherwise push the end out by 7 days whenever it's asked after a day,
      // so a copied cookie asked daily would never end. A session ends SESSION_DAYS after sign-in, whatever happens.
      disableSessionRefresh: true,
      // Off by default; stated because a November 2026 advisory let revoked sessions live on through it.
      cookieCache: { enabled: false },
    },
    // Hashed so a database read doesn't list who is signing in. The codes themselves are encrypted (decision 0095).
    verification: { storeIdentifier: "hashed" },
    rateLimit: { enabled: true, storage: "database", modelName: "rate_limit" },
    telemetry: { enabled: false },
    advanced: {
      useSecureCookies: production,
      // Better Auth turns its origin check off under test runners; ours must run it, so its tests can fail.
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: [ipHeader], ipv6Subnet: 64 },
      database: { validateSchema: false },
    },
    databaseHooks: {
      user: {
        create: {
          // Sign-up is by invite only, by every route: an account is created only during a pending redemption.
          // The name others see lives in app.profile, chosen when the invite is redeemed; the client's is ignored.
          before: async (user, ctx) => {
            if ((await pending(ctx)) === null) throw new APIError("FORBIDDEN", { message: "you need an invite to make an account", code: INVITE_REQUIRED });
            return { data: { ...user, name: "", image: null } };
          },
        },
      },
      account: {
        // Google's tokens are only needed to sign in, which reads the ID token once and never calls Google again, so
        // none is kept: a database read can't act as anyone at Google.
        create: { before: async (account) => ({ data: { ...account, ...NO_TOKENS } }) },
        update: { before: async (account) => ({ data: { ...account, ...NO_TOKENS } }) },
      },
    },
    plugins: [
      emailOTP({
        otpLength: CODE_DIGITS,
        expiresIn: CODE_MINUTES * 60,
        // M7 PR 6e (decision 0095): a live code is sent again rather than replaced, so someone else asking doesn't
        // spoil it; that needs it recoverable, so it's encrypted (codes.ts), not hashed. Wrong codes are counted per
        // address and client before Better Auth sees them (app.ts), so its own count per code no longer uses one up
        // after 3; it matches the hourly limit per address.
        allowedAttempts: 30,
        resendStrategy: "reuse",
        storeOTP: codeCipher(secret),
        // Mails only sign-in codes, and only to an account or to someone redeeming an invite. The mail isn't awaited, and
        // its count is kept for every address, so the time to answer doesn't tell an address with an account from one without.
        sendVerificationOTP: async ({ email, otp, type }, ctx) => {
          if (type !== "sign-in") return;
          // Better Auth moves a code sent again to end 5 minutes later; it may not outlive CODE_LIFE_MINUTES from when it
          // was made, or asking every few minutes would keep one code working for ever. The mail says what's left.
          let minutes = CODE_MINUTES;
          const adapter = ctx?.context?.internalAdapter;
          const identifier = `sign-in-otp-${email.toLowerCase()}`;
          const stored = adapter === undefined ? null : await adapter.findVerificationValue(identifier);
          if (adapter !== undefined && stored != null) {
            const now = Date.now();
            const made = new Date(stored.createdAt).getTime();
            const ends = new Date(stored.expiresAt).getTime();
            const end = Math.min(ends, made + CODE_LIFE_MINUTES * 60_000);
            // Past its life already (which the clamp below keeps from happening): end it, so the next request makes a new one.
            if (end <= now) return void (await adapter.deleteVerificationByIdentifier(identifier));
            if (end < ends) await adapter.updateVerificationByIdentifier(identifier, { expiresAt: new Date(end) });
            minutes = Math.max(1, Math.floor((end - now) / 60_000));
          }
          // Over the hourly mails, a code sent again isn't mailed: the inbox has it already.
          const within = await codes.mail(email, otp);
          const account = await hasAccount(pool, email);
          const invited = (await pending(ctx)) !== null;
          if (!account && !invited) return;
          // While an invite is redeemed, addresses are counted per client (decision 0112): an account's as well, so which
          // take a place says nothing, but only one without an account goes unmailed once the places are taken.
          const allowed = invited ? await codes.invitee(email, clientOf(ctx), account) : true;
          if (within && allowed) void mail.send(signInCode(email, otp, minutes)).catch(onMailError);
        },
      }),
    ],
  } satisfies BetterAuthOptions;
}

export const createAuth = (settings: AuthSettings) => betterAuth(authOptions(settings));
export type Auth = ReturnType<typeof createAuth>;
