import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

/**
 * Signed session tokens (docs/design/m1-editor.md, PRs 3 and 4; docs/design/m2-sync.md, "Accounts and tokens"): HS256
 * JWTs on Node's crypto, issued by `apps/server` from a signed-in session and verified by `apps/sync`. Since M2 PR 6a a
 * token names a user and nothing they may reach: access is looked up per page, so one token covers every workspace and
 * a revocation doesn't wait for a token to expire. The secret is always passed in, so nothing falls back to a
 * development secret by accident.
 */

/** For development and tests only. `checkSecret` refuses it in production. */
export const DEV_SECRET = "flat-workspace-dev-only-hs256-secret-0001";
/** PowerSync's, for development and tests only (M7 PR 6f). `checkSecret` refuses it in production. */
export const DEV_POWERSYNC_SECRET = "flat-workspace-dev-only-powersync-secret-1";
export const AUDIENCE = "flat-workspace-sync";
/** The PowerSync service's audience (powersync/service.yaml): a token for page bodies can't be used for rows, or back. */
export const POWERSYNC_AUDIENCE = "flat-workspace-powersync";
/**
 * A read-only link's viewer (M2 PR 12b): the token names the link, not a person, so a page-body token can't be passed
 * off as a link's, or back.
 */
export const LINK_AUDIENCE = "flat-workspace-link";
/** The name a link's token carries; it is never shown, since a link's viewer sends and receives no presence. */
export const LINK_VIEWER_NAME = "Link viewer";
export const KID = "m1";
/** Tokens live at most 60 minutes; clients renew them. */
export const MAX_LIFETIME_S = 60 * 60;
/** A secret must have at least 32 bytes of key material. */
export const MIN_SECRET_LENGTH = 32;
export const MAX_NAME_UNITS = 100;

/** Who the token is for: a user, and the name others see in presence. */
export type Identity = { sub: string; name: string };
/**
 * `page`, when present, limits the token to one page: the sync service refuses it for any other (M4 PR 4, the API's
 * import jobs replacing a re-imported page's body). The person's access to that page is checked as for any token.
 */
/**
 * `keep`, only with `page`, has the sync service keep the page as a version just before this token's holder first
 * changes it, and says what changed it: a version restored, or a re-import (M5 PR 4). `agent` (M6 PR 2b) keeps the page
 * after each change as well, as a version of its own, and needs `agent`: how the agent was reached and, for one
 * reached through a token, the token's name. Several changes with the same `agent.key` become one version.
 */
export const KEEP_KINDS = ["restore", "import", "agent"] as const;
export type KeepKind = (typeof KEEP_KINDS)[number];
const isKeep = (value: unknown): value is KeepKind => (KEEP_KINDS as readonly unknown[]).includes(value);
export const AGENT_VIAS = ["chat", "mcp"] as const;
/** `key` names the chat panel or the API token the changes came through; `name` is the token's name. */
export type AgentNote = { via: (typeof AGENT_VIAS)[number]; key: string; name?: string };
/** A well-formed note, copied so nothing else a signer added comes with it; null otherwise. */
export function agentNote(value: unknown): AgentNote | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { via, key, name } = value as Record<string, unknown>;
  if (!(AGENT_VIAS as readonly unknown[]).includes(via) || !isId(key)) return null;
  if (name !== undefined && (via !== "mcp" || !isDisplayName(name))) return null;
  return { via: via as AgentNote["via"], key, ...(name === undefined ? {} : { name }) };
}
/**
 * `sid`: the browser session a person's token came from (M7 PR 6b), so apps/sync can close its connections when that
 * session ends. Tokens made on the server, for imports, restores and agents, have none.
 */
export type Claims = Identity & { aud: string; iat: number; exp: number; page?: string; keep?: KeepKind; agent?: AgentNote; sid?: string };

export class TokenError extends Error {
  override name = "TokenError";
}

const b64 = (data: string) => Buffer.from(data).toString("base64url");

/**
 * The key that signs tokens for an audience (M7 PR 6f; decision 0096). Page-body and link tokens each get a key derived
 * from the service's secret by HKDF, labelled with the audience, so one's signature never verifies as the other's.
 * PowerSync's tokens are signed with PowerSync's own secret as it is, since PowerSync reads its key directly
 * (powersync/service.yaml). Any other audience has no key: a new one must be given its own here.
 */
export function keyFor(secret: string, audience: string): Buffer {
  if (audience === POWERSYNC_AUDIENCE) return Buffer.from(secret);
  if (audience !== AUDIENCE && audience !== LINK_AUDIENCE) throw new RangeError(`no key for the audience ${JSON.stringify(audience)}`);
  const cached = derived.get(`${audience}\u0000${secret}`);
  if (cached !== undefined) return cached;
  const key = Buffer.from(hkdfSync("sha256", secret, "", `token key: ${audience}`, 32));
  if (derived.size >= 16) derived.clear();
  derived.set(`${audience}\u0000${secret}`, key);
  return key;
}
const derived = new Map<string, Buffer>();
const sign = (input: string, key: Buffer) => createHmac("sha256", key).update(input).digest("base64url");
const isId = (value: unknown): value is string => typeof value === "string" && /^\S{1,200}$/.test(value);
/** A name others see in presence: visible text of at most MAX_NAME_UNITS UTF-16 units, with no control characters. */
export const isDisplayName = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= MAX_NAME_UNITS && value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * Whether a secret may sign tokens in this environment. In production the development secret and short secrets are
 * refused, so a service started without its real secret fails at startup instead of accepting forgeable tokens.
 */
export function checkSecret(secret: string | undefined, production: boolean): string {
  if (secret === undefined || secret === "") throw new RangeError("a token secret is required");
  if (secret.length < MIN_SECRET_LENGTH) throw new RangeError(`the token secret must be at least ${MIN_SECRET_LENGTH} characters`);
  if (production && (secret === DEV_SECRET || secret === DEV_POWERSYNC_SECRET)) throw new RangeError("the development token secret can't be used in production");
  return secret;
}

/**
 * The mode a service was started in, from NODE_ENV, which must say it (M7 PR 6). A service started with NODE_ENV unset
 * used to run as development, with the development secrets anyone can read in this repository; now it refuses to start.
 * The images set production; `pnpm dev`, the admin script and the e2e stack set development.
 */
export function runMode(env: Record<string, string | undefined>): "production" | "development" | "test" {
  const mode = env["NODE_ENV"];
  if (mode === "production" || mode === "development" || mode === "test") return mode;
  throw new RangeError(`NODE_ENV must be production, development or test, not ${mode === undefined ? "unset" : JSON.stringify(mode)}`);
}

export type IssueOptions = { secret: string; audience?: string; lifetimeS?: number; now?: number; page?: string; keep?: KeepKind; agent?: AgentNote; sid?: string };

export function issueToken(identity: Identity, { secret, audience = AUDIENCE, lifetimeS = 15 * 60, now = Date.now(), page, keep, agent, sid }: IssueOptions): string {
  if (!isId(identity.sub)) throw new RangeError("sub must be 1 to 200 characters with no whitespace");
  if (!isDisplayName(identity.name)) throw new RangeError(`name must be visible text of at most ${MAX_NAME_UNITS} UTF-16 units`);
  if (!Number.isInteger(lifetimeS) || lifetimeS < 1 || lifetimeS > MAX_LIFETIME_S) throw new RangeError(`lifetimeS must be 1 to ${MAX_LIFETIME_S}`);
  if (page !== undefined && !isId(page)) throw new RangeError("page must be 1 to 200 characters with no whitespace");
  if (sid !== undefined && !isId(sid)) throw new RangeError("sid must be 1 to 200 characters with no whitespace");
  if (sid !== undefined && (keep !== undefined || agent !== undefined)) throw new RangeError("sid is for a person's own token, not one kept or an agent's");
  if (keep !== undefined && (!isKeep(keep) || page === undefined)) throw new RangeError("keep must be restore, import or agent, for one page");
  const note = agent === undefined ? undefined : agentNote(agent);
  if (note === null) throw new RangeError("agent must say chat or mcp, with a key, and a name only for mcp");
  if ((keep === "agent") !== (note !== undefined)) throw new RangeError("agent goes with keep agent, and only with it");
  const key = keyFor(secret, audience);
  const iat = Math.floor(now / 1000);
  const header = b64(JSON.stringify({ alg: "HS256", typ: "JWT", kid: KID }));
  const claims: Claims = { sub: identity.sub, name: identity.name, aud: audience, iat, exp: iat + lifetimeS, ...(page === undefined ? {} : { page }), ...(keep === undefined ? {} : { keep }), ...(note === undefined ? {} : { agent: note }), ...(sid === undefined ? {} : { sid }) };
  const payload = b64(JSON.stringify(claims));
  return `${header}.${payload}.${sign(`${header}.${payload}`, key)}`;
}

export type VerifyOptions = { secret: string; audience?: string; now?: number };

/**
 * Verifies the signature, algorithm, audience, expiry, lifetime and claim shapes, and returns the claims. Other claims, such as
 * the workspace M1's tokens carried, are ignored and not returned: nothing may decide access from them. The algorithm and
 * audience are read before the signature is checked, so a token for another audience is refused as "wrong audience"
 * (apps/sync then tries a link's token as one), though each audience's key differs; nothing is trusted until the
 * signature checks out.
 */
export function verifyToken(token: string, { secret, audience = AUDIENCE, now = Date.now() }: VerifyOptions): Claims {
  if (typeof token !== "string") throw new TokenError("malformed token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenError("malformed token");
  const [header, payload, signature] = parts as [string, string, string];
  let head: { alg?: unknown };
  let claims: Partial<Record<keyof Claims, unknown>>;
  try {
    head = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { alg?: unknown };
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as typeof claims;
  } catch {
    throw new TokenError("malformed token");
  }
  if (head === null || typeof head !== "object" || claims === null || typeof claims !== "object") throw new TokenError("malformed token");
  if (head.alg !== "HS256") throw new TokenError("unsupported algorithm");
  if (claims.aud !== audience) throw new TokenError("wrong audience");
  const expected = Buffer.from(sign(`${header}.${payload}`, keyFor(secret, audience)));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new TokenError("bad signature");
  if (!isId(claims.sub)) throw new TokenError("missing subject");
  if (!isDisplayName(claims.name)) throw new TokenError("missing name");
  if (typeof claims.exp !== "number" || typeof claims.iat !== "number") throw new TokenError("missing iat or exp");
  const nowS = Math.floor(now / 1000);
  if (claims.exp <= nowS) throw new TokenError("expired");
  if (claims.iat > nowS + 60) throw new TokenError("issued in the future");
  // No token we issue lives longer than MAX_LIFETIME_S, so a longer one was signed by something else holding the secret
  // (M7 PR 6): refused, as is one that expires before it was issued.
  if (claims.exp - claims.iat > MAX_LIFETIME_S || claims.exp <= claims.iat) throw new TokenError("lifetime out of range");
  if (claims.page !== undefined && !isId(claims.page)) throw new TokenError("malformed page");
  if (claims.sid !== undefined && !isId(claims.sid)) throw new TokenError("malformed sid");
  if (claims.sid !== undefined && (claims.keep !== undefined || claims.agent !== undefined)) throw new TokenError("sid with a kept page or an agent's note");
  if (claims.keep !== undefined && (!isKeep(claims.keep) || claims.page === undefined)) throw new TokenError("malformed keep");
  const note = claims.agent === undefined ? undefined : agentNote(claims.agent);
  if (note === null || (claims.keep === "agent") !== (note !== undefined)) throw new TokenError("malformed agent");
  return {
    sub: claims.sub,
    name: claims.name,
    aud: claims.aud,
    iat: claims.iat,
    exp: claims.exp,
    ...(claims.page === undefined ? {} : { page: claims.page }),
    ...(claims.keep === undefined ? {} : { keep: claims.keep }),
    ...(note === undefined ? {} : { agent: note }),
    ...(claims.sid === undefined ? {} : { sid: claims.sid }),
  };
}

/** "Bearer <token>" → token, or a TokenError. */
export function bearer(header: string | undefined): string {
  const match = /^Bearer ([^\s]+)$/.exec(header ?? "");
  if (!match) throw new TokenError("missing bearer token");
  return match[1] as string;
}
