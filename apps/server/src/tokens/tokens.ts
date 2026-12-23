import { createHash, randomBytes } from "node:crypto";
import { may, type Role } from "@workspace/access";
import type pg from "pg";
import type { ToolLevel } from "../agent/tools.ts";

/**
 * API tokens (docs/design/m6-ai-mcp.md, "API tokens"; M6 PR 3a; decision 0083). A member makes one for themselves in
 * a workspace, for the MCP server: `fw_` and 32 random bytes, shown once. The server keeps its SHA-256 and first
 * characters only. Every call with it checks, now, that it isn't revoked or expired, that its person is still a member
 * who may have tokens, and that MCP is on in the workspace; then counts it against the rate limits.
 */

export const TOKEN = /^fw_[A-Za-z0-9_-]{43}$/;
/** A connected app's access token (M6 PR 4a; decision 0085). Codes and refresh tokens are never bearer tokens. */
export const ACCESS_TOKEN = /^fwo_[A-Za-z0-9_-]{43}$/;
export const LEVELS = ["read", "write", "trash"] as const satisfies readonly ToolLevel[];
/** At most this many working tokens a person has in a workspace. */
export const MAX_TOKENS = 25;
export const NAME_MAX = 100;
/** The expiries a person can choose, in days; or none. */
export const EXPIRY_DAYS = [7, 30, 90, 365] as const;
/** Calls a minute: per token, and per workspace for all its tokens. */
export const TOKEN_CALLS = 60;
export const WORKSPACE_CALLS = 600;
/** How often a token's last use is written, at most. */
export const LAST_USED_EVERY_MS = 60_000;
/** A revoked or expired token is deleted this long after it stopped working. */
export const STOPPED_DAYS = 90;

export class TokenRefusal extends Error {
  override name = "TokenRefusal";
  readonly status: number;
  readonly retryAfterS: number | undefined;
  constructor(status: number, message: string, retryAfterS?: number) {
    super(message);
    this.status = status;
    this.retryAfterS = retryAfterS;
  }
}

/** A token as its person and the workspace's owners and admins see it: never the token or its hash. */
export type TokenView = {
  id: string;
  name: string;
  level: ToolLevel;
  /** The token's first characters; null for a connected app, which has no token of its own. */
  prefix: string | null;
  /** For a connected app (M6 PR 4a): where its details came from, a metadata document's host or "registered". */
  app: { kind: "metadata"; host: string } | { kind: "registered" } | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  expired: boolean;
  /** Whose it is. */
  person: { id: string; name: string | null };
};

/** Who a working token acts as, now. */
export type TokenCaller = {
  tokenId: string;
  tokenName: string;
  userId: string;
  workspaceId: string;
  role: Role;
  level: ToolLevel;
};

export const hashOf = (token: string): Buffer => createHash("sha256").update(token, "utf8").digest();

/** A new token, its hash and its prefix. */
export function newToken(): { token: string; hash: Buffer; prefix: string } {
  const token = `fw_${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashOf(token), prefix: token.slice(0, 9) };
}

const newId = () => `tok_${randomBytes(12).toString("base64url")}`;

/** A name as given, trimmed, or a refusal. */
export function nameOf(value: unknown): string {
  if (typeof value !== "string") throw new TokenRefusal(400, "a name is needed");
  const name = value.trim();
  if (name === "") throw new TokenRefusal(400, "a name is needed");
  if ([...name].length > NAME_MAX) throw new TokenRefusal(400, `a name is at most ${NAME_MAX} characters`);
  // Control characters, and those that turn text around or hide in it, could make a name read as another in an
  // owner's list, in page history and in the activity list. The zero-width joiner and non-joiner stay: emoji and
  // several scripts need them.
  if (/[\p{Cc}\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u.test(name)) throw new TokenRefusal(400, "a name can't hold control or invisible characters");
  return name;
}

type Row = {
  id: string;
  name: string;
  level: ToolLevel;
  prefix: string | null;
  client_kind: "metadata" | "registered" | null;
  client_id: string | null;
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  user_id: string;
  person_name: string | null;
};

const viewOf = (r: Row, now: Date): TokenView => ({
  id: r.id,
  name: r.name,
  level: r.level,
  prefix: r.prefix,
  app: r.client_kind === null ? null : r.client_kind === "metadata" ? { kind: "metadata", host: new URL(r.client_id!).host } : { kind: "registered" },
  createdAt: r.created_at.toISOString(),
  expiresAt: r.expires_at?.toISOString() ?? null,
  lastUsedAt: r.last_used_at?.toISOString() ?? null,
  expired: r.expires_at !== null && r.expires_at <= now,
  person: { id: r.user_id, name: r.person_name },
});

const SELECT = `SELECT t.id, t.name, t.level, t.prefix, t.client_kind, t.client_id, t.created_at, t.expires_at, t.last_used_at, t.user_id, m.name AS person_name
  FROM app.api_token t LEFT JOIN app.workspace_member m ON m.workspace_id = t.workspace_id AND m.user_id = t.user_id`;

/** Tokens not revoked, expired ones included (marked), newest first: one person's, or everyone's in the workspace. */
export async function listTokens(pool: pg.Pool, workspaceId: string, userId: string | null, now = new Date()): Promise<TokenView[]> {
  const { rows } = await pool.query<Row>(
    `${SELECT} WHERE t.workspace_id = $1 AND t.revoked_at IS NULL AND ($2::text IS NULL OR t.user_id = $2) ORDER BY t.created_at DESC, t.id`,
    [workspaceId, userId],
  );
  return rows.map((r) => viewOf(r, now));
}

export type MakeInput = { name?: unknown; level?: unknown; expiresInDays?: unknown };

/**
 * Makes a token for a member, who may make tokens, in a workspace with MCP on. The token is returned once; the server
 * can't show it again.
 */
export async function makeToken(
  pool: pg.Pool,
  who: { userId: string; workspaceId: string; role: Role },
  input: MakeInput,
  now = new Date(),
): Promise<{ token: string; view: TokenView }> {
  if (!may(who.role, "makeTokens")) throw new TokenRefusal(403, "guests can't make access keys");
  const name = nameOf(input.name);
  const level = input.level;
  if (!(LEVELS as readonly unknown[]).includes(level)) throw new TokenRefusal(400, "an access key's level is read, write or trash");
  const days = input.expiresInDays ?? null;
  if (days !== null && !(EXPIRY_DAYS as readonly unknown[]).includes(days)) throw new TokenRefusal(400, `an access key expires in ${EXPIRY_DAYS.join(", ")} days, or never`);
  const expiresAt = days === null ? null : new Date(now.getTime() + (days as number) * 86_400_000);
  const made = newToken();
  const id = newId();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One at a time per person and workspace, so two at once can't both pass the count; the membership row is locked
    // as well, so a removal waits for this, and its trigger then revokes what this made.
    const { rows: member } = await client.query<{ role: Role }>(
      "SELECT role FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2 AND removed_at IS NULL FOR NO KEY UPDATE",
      [who.workspaceId, who.userId],
    );
    if (member[0] === undefined || !may(member[0].role, "makeTokens")) throw new TokenRefusal(403, "only members of this workspace make access keys");
    const { rows: on } = await client.query<{ mcp_enabled: boolean }>("SELECT mcp_enabled FROM app.ai_setting WHERE workspace_id = $1", [who.workspaceId]);
    if (on[0]?.mcp_enabled !== true) throw new TokenRefusal(403, "this workspace doesn't let members connect their own AI tools");
    const { rows: count } = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.api_token WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)",
      [who.workspaceId, who.userId, now],
    );
    if (count[0]!.n >= MAX_TOKENS) throw new TokenRefusal(409, `you have ${MAX_TOKENS} access keys and connected apps here: revoke one first`);
    await client.query(
      "INSERT INTO app.api_token (id, workspace_id, user_id, name, level, hash, prefix, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [id, who.workspaceId, who.userId, name, level, made.hash, made.prefix, now, expiresAt],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const { rows } = await pool.query<Row>(`${SELECT} WHERE t.id = $1`, [id]);
  return { token: made.token, view: viewOf(rows[0]!, now) };
}

/**
 * Revokes a token not yet revoked: its person's own, or any in the workspace for those who manage tokens. A token that
 * isn't there, is another workspace's, is already revoked, or is someone else's for a member gets the same answer.
 */
export async function revokeToken(pool: pg.Pool, who: { userId: string; workspaceId: string; role: Role }, tokenId: string): Promise<void> {
  const anyone = may(who.role, "manageTokens");
  const { rowCount } = await pool.query(
    "UPDATE app.api_token SET revoked_at = now(), revoked_by = $3 WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL AND ($4 OR user_id = $3)",
    [tokenId, who.workspaceId, who.userId, anyone],
  );
  if (rowCount === 0) throw new TokenRefusal(404, "no such access key");
}

/** The token in an Authorization header, or null when there is none that could be one. */
export function bearerOf(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  if (m === null || !(TOKEN.test(m[1]!) || ACCESS_TOKEN.test(m[1]!))) return null;
  return m[1]!;
}

/** The same answer for a token that is unknown, revoked, expired, or whose person can't use it any more. */
const NOT_VALID = () => new TokenRefusal(401, "this token isn't valid: it may have been revoked or have expired, or its person may have left the workspace");

/** Who a token acts as, now, or a refusal. Doesn't count the call: `countCall` does. */
export async function checkToken(pool: pg.Pool, token: string | null, now = new Date()): Promise<TokenCaller> {
  const connected = token !== null && ACCESS_TOKEN.test(token);
  if (token === null || !(connected || TOKEN.test(token))) throw NOT_VALID();
  const { rows } = await pool.query<{
    id: string;
    name: string;
    level: ToolLevel;
    user_id: string;
    workspace_id: string;
    expires_at: Date | null;
    last_used_at: Date | null;
    role: Role | null;
    mcp_enabled: boolean | null;
  }>(
    `SELECT t.id, t.name, t.level, t.user_id, t.workspace_id, LEAST(t.expires_at, g.access_expires) AS expires_at, t.last_used_at, m.role, s.mcp_enabled
       FROM app.api_token t
       ${connected ? "JOIN app.oauth_grant_token g ON g.connection = t.id AND g.access_hash = $1" : "LEFT JOIN (SELECT NULL::timestamptz AS access_expires) g ON true"}
       LEFT JOIN app.workspace_member m ON m.workspace_id = t.workspace_id AND m.user_id = t.user_id AND m.removed_at IS NULL
       LEFT JOIN app.ai_setting s ON s.workspace_id = t.workspace_id
      WHERE ${connected ? "" : "t.hash = $1 AND "}t.revoked_at IS NULL`,
    [hashOf(token)],
  );
  const t = rows[0];
  if (t === undefined || (t.expires_at !== null && t.expires_at <= now) || t.role === null || !may(t.role, "makeTokens")) throw NOT_VALID();
  if (t.mcp_enabled !== true) throw new TokenRefusal(403, "MCP is off in this workspace");
  if (t.last_used_at === null || now.getTime() - t.last_used_at.getTime() >= LAST_USED_EVERY_MS) {
    await pool.query("UPDATE app.api_token SET last_used_at = $2 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < $2)", [t.id, now]);
  }
  return { tokenId: t.id, tokenName: connected ? connectedName(t.name) : t.name, userId: t.user_id, workspaceId: t.workspace_id, role: t.role, level: t.level };
}

const CONNECTED = " (connected app)";

/**
 * A connected app's name as history and the activity list show it: marked, so it can't pass for a person or a token
 * someone named, and cut at a character boundary to fit history's 100 UTF-16 units with the mark.
 */
export function connectedName(name: string): string {
  let out = "";
  for (const ch of name) {
    if (out.length + ch.length + CONNECTED.length > NAME_MAX) break;
    out += ch;
  }
  return `${out.trimEnd()}${CONNECTED}`;
}

const minuteOf = (now: Date) => new Date(Math.floor(now.getTime() / 60_000) * 60_000);

/**
 * Counts a call against its token's limit and then its workspace's, refusing with the seconds to the next minute when
 * either is over. A call refused by its token's limit doesn't count against the workspace's, so one busy token can't
 * use up its teammates' share by being refused.
 */
export async function countCall(pool: pg.Pool, caller: Pick<TokenCaller, "tokenId" | "workspaceId">, now = new Date()): Promise<void> {
  const minute = minuteOf(now);
  const retry = Math.max(1, Math.ceil((minute.getTime() + 60_000 - now.getTime()) / 1000));
  const bump = async (kind: "token" | "workspace", id: string) =>
    (
      await pool.query<{ calls: number }>(
        `INSERT INTO app.api_call_count (kind, id, minute, calls) VALUES ($1, $2, $3, 1)
         ON CONFLICT (kind, id, minute) DO UPDATE SET calls = app.api_call_count.calls + 1 RETURNING calls`,
        [kind, id, minute],
      )
    ).rows[0]!.calls;
  if ((await bump("token", caller.tokenId)) > TOKEN_CALLS) throw new TokenRefusal(429, `this token made more than ${TOKEN_CALLS} calls this minute`, retry);
  if ((await bump("workspace", caller.workspaceId)) > WORKSPACE_CALLS) {
    throw new TokenRefusal(429, `this workspace's tokens made more than ${WORKSPACE_CALLS} calls this minute`, retry);
  }
}

/** Deletes counts older than an hour, and tokens that stopped working more than STOPPED_DAYS ago. */
export async function pruneTokens(pool: pg.Pool, now = new Date()): Promise<number> {
  const counts = await pool.query("DELETE FROM app.api_call_count WHERE minute < $1", [new Date(now.getTime() - 3_600_000)]);
  const stopped = await pool.query("DELETE FROM app.api_token WHERE COALESCE(revoked_at, expires_at) < $1", [new Date(now.getTime() - STOPPED_DAYS * 86_400_000)]);
  return (counts.rowCount ?? 0) + (stopped.rowCount ?? 0);
}
