import { may, type Role } from "@workspace/access";
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { ToolLevel } from "../agent/tools.ts";
import { EXPIRY_DAYS, hashOf, LEVELS, MAX_TOKENS } from "../tokens/tokens.ts";
import { findClient, isLoopback, redirectAllowed, type Client, type MetadataClients } from "./clients.ts";

/**
 * The authorization code flow of the MCP server's authorization server (M6 PR 4a; decision 0085): checking a request,
 * approving it as a code, and redeeming codes and refresh tokens. A connection is a token row with a client and no
 * secret of its own; its access and refresh tokens are in app.oauth_grant_token.
 */

export const CODE_S = 60;
export const ACCESS_S = 3_600;
export const REFRESH_DAYS = 30;
/** A refresh token used again this soon after it was rotated is a retry, not a copy. */
export const RETRY_GRACE_S = 30;
export const STATE_MAX = 500;

export const CODE = /^fwc_[A-Za-z0-9_-]{43}$/;
export const ACCESS = /^fwo_[A-Za-z0-9_-]{43}$/;
export const REFRESH = /^fwr_[A-Za-z0-9_-]{43}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const RANK: Record<ToolLevel, number> = { read: 0, write: 1, trash: 2 };

/** The scope a level grants: each level includes those below it. */
export const scopeOf = (level: ToolLevel): string => LEVELS.slice(0, RANK[level] + 1).join(" ");

/**
 * The highest level a scope asks for. Scopes we don't know (offline_access, openid, a client's own) are ignored; none
 * of ours, or no scope, means read and write.
 */
export function levelAsked(scope: unknown): ToolLevel {
  const asked = typeof scope === "string" ? scope.split(/\s+/).filter((s): s is ToolLevel => (LEVELS as readonly string[]).includes(s)) : [];
  if (asked.length === 0) return "write";
  return asked.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}

/** An authorization request's parameters, as the page sends them from its address. */
export type AuthorizeParams = Readonly<Record<string, unknown>>;

/** Why a request can't go on, and whether the client may be told. */
export type Refused =
  /** The client or its redirect didn't check out: nothing may be sent there. */
  | { readonly kind: "untrusted"; readonly message: string }
  /** Anything else: the page shows it, with a link back to the client carrying the error. */
  | { readonly kind: "back"; readonly message: string; readonly back: string };

export type Checked = {
  readonly kind: "ok";
  readonly client: Client;
  readonly redirectUri: string;
  /** Whether the request named redirect_uri: then the token request must name it too (RFC 6749 §4.1.3). */
  readonly redirectSent: boolean;
  readonly challenge: string;
  readonly state: string | null;
  /** The highest level the client asked for: the consent screen offers up to this. */
  readonly maxLevel: ToolLevel;
  /** Whether the redirect goes to the person's own computer. */
  readonly loopback: boolean;
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The address back to the client, carrying the answer and the issuer (RFC 9207), keeping any query it had. */
export function backTo(redirectUri: string, issuer: string, answer: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(answer)) if (v !== null) url.searchParams.append(k, v);
  url.searchParams.append("iss", issuer);
  return url.href;
}

/** Whether a resource indicator names this server: absent, or the MCP endpoint with or without a trailing slash. */
export const isOurResource = (resource: unknown, issuer: string): boolean =>
  resource === undefined || resource === `${issuer}/mcp` || resource === `${issuer}/mcp/`;

/** Checks an authorization request, in the order that decides what the client may be told. */
export async function checkRequest(pool: pg.Pool, documents: MetadataClients, issuer: string, p: AuthorizeParams): Promise<Checked | Refused> {
  const client = await findClient(pool, documents, p["client_id"]);
  if (client === null) return { kind: "untrusted", message: "This app's details couldn't be read, so it can't be connected." };
  const sent = str(p["redirect_uri"]);
  const redirectUri = sent ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : null);
  if (redirectUri === null || !redirectAllowed(redirectUri, client.redirectUris)) {
    return { kind: "untrusted", message: "This app asked to send you somewhere it didn't register, so it can't be connected." };
  }
  const state = p["state"] === undefined ? null : str(p["state"]);
  const back = (error: string, message: string): Refused => ({
    kind: "back",
    message,
    back: backTo(redirectUri, issuer, { error, error_description: message, state: state !== null && state.length <= STATE_MAX ? state : null }),
  });
  if (state !== null && state.length > STATE_MAX) return back("invalid_request", `state is at most ${STATE_MAX} characters`);
  if (p["state"] !== undefined && state === null) return back("invalid_request", "state must be text");
  if (p["response_type"] !== "code") return back("unsupported_response_type", "response_type must be code");
  const challenge = str(p["code_challenge"]);
  if (challenge === null || p["code_challenge_method"] !== "S256" || !CHALLENGE.test(challenge)) {
    return back("invalid_request", "a code_challenge made with S256 (PKCE) is required");
  }
  if (!isOurResource(p["resource"], issuer)) return back("invalid_target", `resource must be ${issuer}/mcp`);
  if (p["scope"] !== undefined && typeof p["scope"] !== "string") return back("invalid_scope", "scope must be text");
  return { kind: "ok", client, redirectUri, redirectSent: sent !== null, challenge, state, maxLevel: levelAsked(p["scope"]), loopback: isLoopback(redirectUri) };
}

/** A workspace the person could connect an app to, and why not when they can't. */
export type ConsentWorkspace = { id: string; name: string; mcpEnabled: boolean; full: boolean };

/** The workspaces where the person may make tokens, with whether MCP is on there and whether they have MAX_TOKENS. */
export async function consentWorkspaces(pool: pg.Pool, userId: string, now = new Date()): Promise<ConsentWorkspace[]> {
  const { rows } = await pool.query<{ id: string; name: string; role: Role; mcp: boolean | null; tokens: number }>(
    `SELECT w.id, w.name, m.role, s.mcp_enabled AS mcp,
            (SELECT count(*)::int FROM app.api_token t WHERE t.workspace_id = w.id AND t.user_id = m.user_id AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > $2)) AS tokens
       FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id
       LEFT JOIN app.ai_setting s ON s.workspace_id = w.id
      WHERE m.user_id = $1 AND m.removed_at IS NULL
      ORDER BY w.name, w.id`,
    [userId, now],
  );
  return rows.filter((r) => may(r.role, "makeTokens")).map((r) => ({ id: r.id, name: r.name, mcpEnabled: r.mcp === true, full: r.tokens >= MAX_TOKENS }));
}

/** `refreshes`, when sent, is what the consent screen showed: whether the app may renew its access (M7 PR 6f). */
export type Choices = { readonly workspaceId: unknown; readonly level: unknown; readonly expiresInDays: unknown; readonly refreshes?: unknown };

export class ConsentRefusal extends Error {
  override name = "ConsentRefusal";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Approves a checked request as a code for the person's choices, or refuses. Makes nothing else: the connection is
 * made when the code is redeemed, so an approval never redeemed leaves nothing behind.
 */
export async function approve(pool: pg.Pool, checked: Checked, issuer: string, userId: string, choices: Choices, now = new Date()): Promise<string> {
  const level = choices.level;
  if (!(LEVELS as readonly unknown[]).includes(level) || RANK[level as ToolLevel] > RANK[checked.maxLevel]) {
    throw new ConsentRefusal(400, `this app asked for at most ${scopeOf(checked.maxLevel).replaceAll(" ", ", ")}`);
  }
  if (!(EXPIRY_DAYS as readonly unknown[]).includes(choices.expiresInDays)) throw new ConsentRefusal(400, `a connection lasts ${EXPIRY_DAYS.join(", ")} days`);
  // The app's metadata document may have changed since the screen was drawn: never approve other than what was shown.
  if (choices.refreshes !== undefined && choices.refreshes !== checked.client.refresh) throw new ConsentRefusal(409, "this app has changed what it asks for: look again before you connect it");
  const workspace = (await consentWorkspaces(pool, userId, now)).find((w) => w.id === choices.workspaceId);
  if (workspace === undefined) throw new ConsentRefusal(403, "only members of a workspace connect apps to it");
  if (!workspace.mcpEnabled) throw new ConsentRefusal(403, "that workspace doesn't let members connect their own AI tools");
  if (workspace.full) throw new ConsentRefusal(409, `you have ${MAX_TOKENS} access keys and connected apps there: revoke one first`);
  const code = `fwc_${randomBytes(32).toString("base64url")}`;
  await pool.query(
    `INSERT INTO app.oauth_code (hash, client_kind, client_id, client_name, redirect_uri, redirect_sent, challenge, workspace_id, user_id, level, expires_in_days, created_at, expires_at, refresh)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [hashOf(code), checked.client.kind, checked.client.id, checked.client.name, checked.redirectUri, checked.redirectSent, checked.challenge, workspace.id, userId, level, choices.expiresInDays, now, new Date(now.getTime() + CODE_S * 1000), checked.client.refresh],
  );
  return backTo(checked.redirectUri, issuer, { code, state: checked.state });
}

/** The address back to the client saying the person said no. */
export const deny = (checked: Checked, issuer: string): string => backTo(checked.redirectUri, issuer, { error: "access_denied", error_description: "the person didn't connect the app", state: checked.state });

/** An error from the token endpoint, as RFC 6749 §5.2 shapes it. */
export class OAuthError extends Error {
  override name = "OAuthError";
  readonly code: string;
  readonly status: number;
  constructor(code: string, description: string, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

/** `refresh_token` only for a client whose grant types include it (RFC 6749 §5.1 makes it optional; M7 PR 6f). */
export type TokenAnswer = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token?: string; scope: string };

const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

/**
 * Makes a connection's next access and refresh tokens; the refresh token never outlives the connection. A connection
 * that can't refresh gets an access token alone, its row kept until that expires.
 */
async function issue(client: pg.PoolClient, connection: string, connectionExpires: Date, level: ToolLevel, now: Date, refreshable = true): Promise<{ id: string; answer: TokenAnswer }> {
  const access = newSecret("fwo");
  const refresh = refreshable ? newSecret("fwr") : null;
  const id = `ogt_${randomBytes(12).toString("base64url")}`;
  const refreshEnd = Math.min(now.getTime() + REFRESH_DAYS * 86_400_000, connectionExpires.getTime());
  const accessEnd = Math.min(now.getTime() + ACCESS_S * 1000, refreshEnd);
  await client.query(
    "INSERT INTO app.oauth_grant_token (id, connection, access_hash, access_expires, refresh_hash, refresh_expires, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [id, connection, hashOf(access), new Date(accessEnd), refresh === null ? null : hashOf(refresh), new Date(refresh === null ? accessEnd : refreshEnd), now],
  );
  const answer: TokenAnswer = { access_token: access, token_type: "Bearer", expires_in: Math.max(1, Math.floor((accessEnd - now.getTime()) / 1000)), scope: scopeOf(level) };
  if (refresh !== null) answer.refresh_token = refresh;
  return { id, answer };
}

/** Whether the person may still have the connection: a member who may make tokens, with MCP on. Locks the membership. */
async function stillAllowed(client: pg.PoolClient, workspaceId: string, userId: string): Promise<string | null> {
  const { rows } = await client.query<{ role: Role; mcp: boolean | null }>(
    `SELECT m.role, (SELECT mcp_enabled FROM app.ai_setting WHERE workspace_id = m.workspace_id) AS mcp
       FROM app.workspace_member m WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.removed_at IS NULL FOR NO KEY UPDATE OF m`,
    [workspaceId, userId],
  );
  const r = rows[0];
  if (r === undefined || !may(r.role, "makeTokens")) return "the person who connected this app can't any more";
  if (r.mcp !== true) return "MCP is off in this workspace";
  return null;
}

async function inTransaction<T>(pool: pg.Pool, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await run(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Ends a connection found to be in more than one pair of hands, then refuses. Commits the revocation first. */
class Revoke extends Error {
  readonly connection: string;
  readonly description: string;
  constructor(connection: string, description: string) {
    super(description);
    this.connection = connection;
    this.description = description;
  }
}

async function withRevocation<T>(pool: pg.Pool, run: (client: pg.PoolClient) => Promise<T>, now: Date): Promise<T> {
  try {
    return await inTransaction(pool, run);
  } catch (error) {
    if (!(error instanceof Revoke)) throw error;
    await pool.query("UPDATE app.api_token SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL", [error.connection, now]);
    throw new OAuthError("invalid_grant", error.description);
  }
}

const verifies = (verifier: string, challenge: string) => createHash("sha256").update(verifier, "ascii").digest("base64url") === challenge;

/** Redeems a code: checks it, makes the connection and its first tokens. */
export async function redeemCode(pool: pg.Pool, issuer: string, form: Readonly<Record<string, string>>, now = new Date()): Promise<TokenAnswer> {
  const code = form["code"] ?? "";
  const verifier = form["code_verifier"] ?? "";
  if (!CODE.test(code)) throw new OAuthError("invalid_grant", "that code isn't valid");
  if (!VERIFIER.test(verifier)) throw new OAuthError("invalid_request", "a code_verifier of 43 to 128 characters is required");
  if (!isOurResource(form["resource"], issuer)) throw new OAuthError("invalid_target", `resource must be ${issuer}/mcp`);
  return withRevocation(
    pool,
    async (client) => {
      const { rows } = await client.query<{
        client_kind: "metadata" | "registered";
        client_id: string;
        client_name: string;
        redirect_uri: string;
        redirect_sent: boolean;
        challenge: string;
        workspace_id: string;
        user_id: string;
        level: ToolLevel;
        expires_in_days: number;
        expires_at: Date;
        used_at: Date | null;
        connection: string | null;
        refresh: boolean;
      }>("SELECT * FROM app.oauth_code WHERE hash = $1 FOR UPDATE", [hashOf(code)]);
      const c = rows[0];
      if (c === undefined) throw new OAuthError("invalid_grant", "that code isn't valid");
      if (form["client_id"] !== c.client_id) throw new OAuthError("invalid_grant", "that code was issued to another app");
      // A code used twice: whoever has the first use's tokens may not be who should (RFC 6749 §4.1.2). Only when the app
      // and its verifier match (M7 PR 6): someone who saw a spent code but holds neither can't end the connection.
      if (c.used_at !== null) {
        if (!verifies(verifier, c.challenge)) throw new OAuthError("invalid_grant", "that code isn't valid");
        throw new Revoke(c.connection!, "that code was already used, so the connection it made has been ended");
      }
      if (c.expires_at <= now) throw new OAuthError("invalid_grant", "that code has expired");
      // Required when the authorization request named it; otherwise it may be left out, but not changed.
      const sentRedirect = form["redirect_uri"];
      if (c.redirect_sent ? sentRedirect !== c.redirect_uri : sentRedirect !== undefined && sentRedirect !== c.redirect_uri) {
        throw new OAuthError("invalid_grant", "redirect_uri isn't the one the code was issued for");
      }
      if (!verifies(verifier, c.challenge)) throw new OAuthError("invalid_grant", "code_verifier doesn't match the code_challenge");
      const why = await stillAllowed(client, c.workspace_id, c.user_id);
      if (why !== null) throw new OAuthError("invalid_grant", why);
      const { rows: count } = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.api_token WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3)",
        [c.workspace_id, c.user_id, now],
      );
      if (count[0]!.n >= MAX_TOKENS) throw new OAuthError("invalid_grant", `the person has ${MAX_TOKENS} tokens and connected apps there`);
      const id = `tok_${randomBytes(12).toString("base64url")}`;
      // A client that can't refresh is connected for one access token: the connection ends with it, so asking again
      // every hour doesn't fill the person's MAX_TOKENS with connections nothing can use (M7 PR 6f).
      const expires = new Date(now.getTime() + (c.refresh ? c.expires_in_days * 86_400_000 : ACCESS_S * 1000));
      await client.query(
        `INSERT INTO app.api_token (id, workspace_id, user_id, name, level, created_at, expires_at, client_kind, client_id, registered_client, refreshable)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [id, c.workspace_id, c.user_id, c.client_name, c.level, now, expires, c.client_kind, c.client_id, c.client_kind === "registered" ? c.client_id : null, c.refresh],
      );
      await client.query("UPDATE app.oauth_code SET used_at = $2, connection = $3 WHERE hash = $1", [hashOf(code), now, id]);
      return (await issue(client, id, expires, c.level, now, c.refresh)).answer;
    },
    now,
  );
}

/** Redeems a refresh token: a new pair, the old one stopped; a copy used later ends the connection. */
export async function redeemRefresh(pool: pg.Pool, issuer: string, form: Readonly<Record<string, string>>, now = new Date()): Promise<TokenAnswer> {
  const refresh = form["refresh_token"] ?? "";
  if (!REFRESH.test(refresh)) throw new OAuthError("invalid_grant", "that refresh token isn't valid");
  if (!isOurResource(form["resource"], issuer)) throw new OAuthError("invalid_target", `resource must be ${issuer}/mcp`);
  return withRevocation(
    pool,
    async (client) => {
      const { rows } = await client.query<{
        id: string;
        connection: string;
        refresh_expires: Date;
        rotated_at: Date | null;
        replaced: string | null;
        client_id: string;
        workspace_id: string;
        user_id: string;
        level: ToolLevel;
        /** A connection always expires (constraint api_token_kind). */
        expires_at: Date;
        revoked_at: Date | null;
        refreshable: boolean;
      }>(
        `SELECT g.id, g.connection, g.refresh_expires, g.rotated_at, g.replaced, t.client_id, t.workspace_id, t.user_id, t.level, t.expires_at, t.revoked_at, t.refreshable
           FROM app.oauth_grant_token g JOIN app.api_token t ON t.id = g.connection
          WHERE g.refresh_hash = $1 FOR UPDATE OF g, t`,
        [hashOf(refresh)],
      );
      const g = rows[0];
      if (g === undefined || g.revoked_at !== null) throw new OAuthError("invalid_grant", "that refresh token isn't valid");
      if (form["client_id"] !== g.client_id) throw new OAuthError("invalid_grant", "that refresh token was issued to another app");
      // A connection made for a client without refresh_token has no refresh token to send; this stops one that came by
      // another way (RFC 6749 §5.2).
      if (!g.refreshable) throw new OAuthError("unauthorized_client", "this app didn't register to refresh its tokens: connect it again");
      if (g.rotated_at !== null && now.getTime() - g.rotated_at.getTime() > RETRY_GRACE_S * 1000) {
        throw new Revoke(g.connection, "that refresh token was already used, so the connection has been ended");
      }
      // A retry within the grace: the pair it made must not have been used yet, or a copy of this token is in other hands.
      let superseded: string | null = null;
      if (g.rotated_at !== null && g.replaced !== null) {
        const { rows: after } = await client.query<{ rotated_at: Date | null }>("SELECT rotated_at FROM app.oauth_grant_token WHERE id = $1 FOR UPDATE", [g.replaced]);
        if (after[0]?.rotated_at != null) throw new Revoke(g.connection, "that refresh token was already used, so the connection has been ended");
        superseded = g.replaced;
      }
      if (g.refresh_expires <= now || g.expires_at <= now) throw new OAuthError("invalid_grant", "that refresh token has expired");
      const why = await stillAllowed(client, g.workspace_id, g.user_id);
      if (why !== null) throw new OAuthError("invalid_grant", why);
      const next = await issue(client, g.connection, g.expires_at, g.level, now);
      // A retry within the grace keeps the first rotation's time, so the grace can't be stretched by retrying. The pair
      // the first try made is stopped and marked as replaced, so only one pair is ever live, and that pair's refresh
      // token, used after the grace, ends the connection like any other copy.
      if (g.rotated_at === null) await client.query("UPDATE app.oauth_grant_token SET rotated_at = $2, replaced = $3 WHERE id = $1", [g.id, now, next.id]);
      else {
        await client.query("UPDATE app.oauth_grant_token SET replaced = $2 WHERE id = $1", [g.id, next.id]);
        if (superseded !== null) {
          await client.query("UPDATE app.oauth_grant_token SET rotated_at = $2, replaced = $3, access_expires = LEAST(access_expires, $2) WHERE id = $1", [superseded, now, next.id]);
        }
      }
      return next.answer;
    },
    now,
  );
}

/** Deletes codes and connection tokens that can't be used any more. Connections themselves go with the tokens. */
export async function pruneGrants(pool: pg.Pool, now = new Date()): Promise<number> {
  const codes = await pool.query("DELETE FROM app.oauth_code WHERE expires_at < $1", [new Date(now.getTime() - 86_400_000)]);
  // A rotated refresh token is kept until it would have expired, so a copy used late is still recognised.
  const tokens = await pool.query("DELETE FROM app.oauth_grant_token WHERE refresh_expires < $1", [now]);
  return (codes.rowCount ?? 0) + (tokens.rowCount ?? 0);
}
