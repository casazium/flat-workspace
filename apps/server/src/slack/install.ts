import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { Grant, SlackApi } from "./api.ts";

/**
 * A workspace's Slack connection (docs/design/m5-comments.md, "Slack"; M5 PR 5; decision 0069): the bot's token,
 * encrypted at rest, and the state that ties Slack's answer to who asked. A copy of the database alone can't send to
 * anyone's Slack: the key is in the server's environment.
 */
export const TOKEN_KEY_BYTES = 32;

/** AES-256-GCM: nonce, tag, ciphertext. The workspace is authenticated with it, so a token moved to another's row doesn't open. */
export function sealToken(key: Buffer, workspaceId: string, token: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(workspaceId, "utf8"));
  const sealed = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
}

/** The token, or null when it was sealed with another key or for another workspace, or was changed. */
export function openToken(key: Buffer, workspaceId: string, sealed: Buffer): string | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(workspaceId, "utf8"));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** How long someone has to say yes in Slack. Slack's own code lasts as long. */
export const STATE_MINUTES = 10;
export type Asked = { readonly userId: string; readonly workspaceId: string };

/** A key of its own from the server's secret, so this signature can't stand in for another. */
const sign = (secret: string, payload: string) => createHmac("sha256", createHmac("sha256", secret).update("slack-connect-state").digest()).update(payload).digest();

/**
 * What goes to Slack and comes back: who asked, for which workspace, until when. Slack's answer is only taken from the
 * same person, signed in, so nobody can have someone else's browser finish a connection they began.
 */
export function connectState(secret: string, { userId, workspaceId }: Asked, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify([userId, workspaceId, now + STATE_MINUTES * 60_000]), "utf8").toString("base64url");
  return `${payload}.${sign(secret, payload).toString("base64url")}`;
}
export function readConnectState(secret: string, state: string, now = Date.now()): Asked | null {
  const match = /^([\w-]+)\.([\w-]{43})$/.exec(state);
  if (match === null) return null;
  const [, payload, signature] = match as unknown as [string, string, string];
  if (!timingSafeEqual(Buffer.from(signature, "base64url"), sign(secret, payload))) return null;
  const [userId, workspaceId, until] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as [string, string, number];
  return now < until ? { userId, workspaceId } : null;
}

export type Connection = { readonly team: string; readonly connectedAt: string; readonly connectedBy: string | null; readonly broken: boolean };

/** What owners and admins see of the connection; never the token. */
export async function connection(pool: pg.Pool, workspaceId: string): Promise<Connection | null> {
  const { rows } = await pool.query<{ team_name: string; connected_at: Date; name: string | null; broken: boolean }>(
    `SELECT i.team_name, i.connected_at, m.name, i.broken_at IS NOT NULL AS broken
     FROM app.slack_install i LEFT JOIN app.workspace_member m ON m.workspace_id = i.workspace_id AND m.user_id = i.connected_by WHERE i.workspace_id = $1`,
    [workspaceId],
  );
  const [row] = rows;
  return row === undefined ? null : { team: row.team_name, connectedAt: row.connected_at.toISOString(), connectedBy: row.name, broken: row.broken };
}

type Stored = { team_id: string; token: Buffer };
export type InstallDeps = { readonly pool: pg.Pool; readonly api: SlackApi; readonly key: Buffer; readonly log?: (message: string) => void };

/**
 * Hands a token back to Slack, unless another workspace here is connected to the same Slack team: Slack gives one app one
 * bot token a team, so theirs is the same one. A failure leaves nothing to undo: we no longer have the token.
 */
async function letGo({ pool, api, key, log = () => {} }: InstallDeps, workspaceId: string, old: Stored): Promise<void> {
  const { rowCount } = await pool.query("SELECT 1 FROM app.slack_install WHERE team_id = $1 LIMIT 1", [old.team_id]);
  if (rowCount !== 0) return;
  const token = openToken(key, workspaceId, old.token);
  if (token === null) return;
  await api.revoke(token).catch((error: unknown) => log(`Slack's token for ${workspaceId} was deleted but not revoked: ${error instanceof Error ? error.message : "unknown error"}`));
}

/** Keeps a workspace's new token, in place of any it had. Messages start from now: nobody is sent what went unread before. */
export async function connect(deps: InstallDeps, { userId, workspaceId }: Asked, { token, teamId, teamName }: Grant): Promise<void> {
  const { rows } = await deps.pool.query<Stored>(
    `WITH old AS (SELECT team_id, token FROM app.slack_install WHERE workspace_id = $1),
     put AS (
       INSERT INTO app.slack_install (workspace_id, team_id, team_name, token, connected_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id) DO UPDATE SET team_id = EXCLUDED.team_id, team_name = EXCLUDED.team_name, token = EXCLUDED.token, connected_by = EXCLUDED.connected_by, connected_at = now(), broken_at = NULL, hold_until = NULL
     )
     SELECT team_id, token FROM old WHERE team_id <> $2`,
    [workspaceId, teamId, teamName, sealToken(deps.key, workspaceId, token), userId],
  );
  if (rows[0] !== undefined) await letGo(deps, workspaceId, rows[0]);
}

/** Deletes a workspace's token and hands it back. Returns whether there was one. */
export async function disconnect(deps: InstallDeps, workspaceId: string): Promise<boolean> {
  const { rows } = await deps.pool.query<Stored>("DELETE FROM app.slack_install WHERE workspace_id = $1 RETURNING team_id, token", [workspaceId]);
  if (rows[0] === undefined) return false;
  await letGo(deps, workspaceId, rows[0]);
  return true;
}
