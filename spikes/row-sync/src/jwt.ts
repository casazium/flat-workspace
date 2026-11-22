import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Minimal HS256 JWTs for the spike, with Node's crypto only. PowerSync verifies them with the same key
 * (powersync/service.yaml); the write backend verifies them itself. Local-only secret.
 */
export const SPIKE_SECRET = "spike-local-only-hs256-secret-do-not-reuse-0001";
export const SPIKE_KID = "spike";
export const SPIKE_AUDIENCE = "powersync-spike";
/** PowerSync refuses tokens older than 60 minutes. */
export const MAX_LIFETIME_S = 60 * 60;

const b64 = (data: string | Buffer) => Buffer.from(data).toString("base64url");
const sign = (input: string, secret: string) => createHmac("sha256", secret).update(input).digest("base64url");

export type Claims = { sub: string; aud: string; iat: number; exp: number };

export function issueToken(
  userId: string,
  { secret = SPIKE_SECRET, audience = SPIKE_AUDIENCE, lifetimeS = 15 * 60, now = Date.now() } = {},
): string {
  if (!/^\S+$/.test(userId)) throw new RangeError("userId must be non-empty with no whitespace");
  if (!Number.isInteger(lifetimeS) || lifetimeS < 1 || lifetimeS > MAX_LIFETIME_S) {
    throw new RangeError(`lifetimeS must be 1 to ${MAX_LIFETIME_S}`);
  }
  const iat = Math.floor(now / 1000);
  const header = b64(JSON.stringify({ alg: "HS256", typ: "JWT", kid: SPIKE_KID }));
  const payload = b64(JSON.stringify({ sub: userId, aud: audience, iat, exp: iat + lifetimeS } satisfies Claims));
  return `${header}.${payload}.${sign(`${header}.${payload}`, secret)}`;
}

export class TokenError extends Error {
  override name = "TokenError";
}

/** Verify signature, algorithm, audience and expiry; returns the claims. */
export function verifyToken(token: string, { secret = SPIKE_SECRET, audience = SPIKE_AUDIENCE, now = Date.now() } = {}): Claims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenError("malformed token");
  const [header, payload, signature] = parts as [string, string, string];
  const expected = Buffer.from(sign(`${header}.${payload}`, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new TokenError("bad signature");
  let head: { alg?: unknown };
  let claims: Partial<Claims>;
  try {
    head = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { alg?: unknown };
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<Claims>;
  } catch {
    throw new TokenError("malformed token");
  }
  if (head.alg !== "HS256") throw new TokenError("unsupported algorithm");
  if (claims.aud !== audience) throw new TokenError("wrong audience");
  if (typeof claims.sub !== "string" || claims.sub === "") throw new TokenError("missing subject");
  if (typeof claims.exp !== "number" || typeof claims.iat !== "number") throw new TokenError("missing iat or exp");
  const nowS = Math.floor(now / 1000);
  if (claims.exp <= nowS) throw new TokenError("expired");
  if (claims.iat > nowS + 60) throw new TokenError("issued in the future");
  return claims as Claims;
}

/** "Bearer <token>" → token, or a TokenError. */
export function bearer(header: string | undefined): string {
  const match = /^Bearer ([^\s]+)$/.exec(header ?? "");
  if (!match) throw new TokenError("missing bearer token");
  return match[1] as string;
}
