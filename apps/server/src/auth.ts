import { visibleMembers, type Role } from "@workspace/access";
import { isDisplayName } from "@workspace/tokens";
import type pg from "pg";
import { hashSecret, isSecret, newId, newSecret } from "./secrets.ts";

/**
 * M1's invite sign-in (docs/design/m1-editor.md, PR 4). Each partner workspace gets invite links; accepting one with a
 * display name creates a user in that workspace and a session. Only hashes of the secrets are stored. M2's accounts
 * replace all of this.
 */
export const SESSION_DAYS = 30;
export const INVITE_DAYS = 14;
export const MAX_INVITE_DAYS = 365;

export type Session = { userId: string; userName: string; workspaceId: string; workspaceName: string };

/** Any invite that can't be used: unknown, expired, revoked or used up. The caller isn't told which. */
export class InviteError extends Error {
  override name = "InviteError";
}

const isId = (value: string) => /^\S{1,200}$/.test(value);

/** Creates the workspace if it doesn't exist yet, and returns its name as stored. */
export async function ensureWorkspace(pool: pg.Pool, id: string, name: string): Promise<string> {
  if (!isId(id)) throw new RangeError("a workspace id is 1 to 200 characters with no whitespace");
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > 200) throw new RangeError("a workspace name is 1 to 200 characters");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, trimmed]);
  return (await pool.query<{ name: string }>("SELECT name FROM app.workspace WHERE id = $1", [id])).rows[0]!.name;
}

/**
 * `role` makes an account invite (M2), redeemed by a signed-in account with that role. Without one it is M1's invite,
 * which creates a member without an account, until M2 PR 5b moves the web app to accounts.
 */
export type InviteOptions = { days?: number; maxUses?: number | null; role?: Role | null; createdBy?: string | null };
export type Invite = { id: string; secret: string; expiresAt: Date };

/** A new invite to an existing workspace. The secret is returned once and never stored. */
export async function createInvite(pool: pg.Pool, workspaceId: string, { days = INVITE_DAYS, maxUses = null, role = null, createdBy = null }: InviteOptions = {}): Promise<Invite> {
  if (!Number.isInteger(days) || days < 1 || days > MAX_INVITE_DAYS) throw new RangeError(`days must be a whole number from 1 to ${MAX_INVITE_DAYS}`);
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw new RangeError("maxUses must be a positive whole number");
  const secret = newSecret();
  const id = newId("inv");
  const created = await pool.query<{ expires_at: Date }>(
    "INSERT INTO app.invite (id, workspace_id, secret_hash, max_uses, expires_at, role, created_by) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6, $7) RETURNING expires_at",
    [id, workspaceId, hashSecret(secret), maxUses, days, role, createdBy],
  );
  return { id, secret, expiresAt: created.rows[0]!.expires_at };
}

/** Revokes an invite. Sessions it already created stay valid. Returns false if there was nothing to revoke. */
export async function revokeInvite(pool: pg.Pool, id: string): Promise<boolean> {
  const revoked = await pool.query("UPDATE app.invite SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [id]);
  return revoked.rowCount === 1;
}

export type SignIn = { secret: string; expiresAt: Date; session: Session };

/** Uses an invite: one use is counted, and a user and a session are created, all or nothing. */
export async function acceptInvite(pool: pg.Pool, inviteSecret: string, displayName: string): Promise<SignIn> {
  const name = displayName.trim();
  if (!isDisplayName(name)) throw new RangeError("a name is visible text of at most 100 characters");
  if (!isSecret(inviteSecret)) throw new InviteError("this invite link isn't valid");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const used = await client.query<{ workspace_id: string; workspace_name: string }>(
      `UPDATE app.invite i SET uses = uses + 1 FROM app.workspace w
       WHERE i.secret_hash = $1 AND w.id = i.workspace_id AND i.revoked_at IS NULL AND i.expires_at > now() AND (i.max_uses IS NULL OR i.uses < i.max_uses) AND i.role IS NULL
       RETURNING i.workspace_id, w.name AS workspace_name`,
      [hashSecret(inviteSecret)],
    );
    if (used.rowCount === 0) throw new InviteError("this invite link isn't valid");
    const { workspace_id: workspaceId, workspace_name: workspaceName } = used.rows[0]!;
    const userId = newId("u");
    await client.query("INSERT INTO app.member (id, workspace_id, name) VALUES ($1, $2, $3)", [userId, workspaceId, name]);
    const secret = newSecret();
    const session = await client.query<{ expires_at: Date }>(
      "INSERT INTO app.session (secret_hash, member_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3)) RETURNING expires_at",
      [hashSecret(secret), userId, SESSION_DAYS],
    );
    await client.query("COMMIT");
    return { secret, expiresAt: session.rows[0]!.expires_at, session: { userId, userName: name, workspaceId, workspaceName } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** The session for a secret, or null if it's unknown, expired or signed out. */
export async function sessionFor(pool: pg.Pool, secret: string): Promise<Session | null> {
  if (!isSecret(secret)) return null;
  const found = await pool.query<Session>(
    `SELECT u.id AS "userId", u.name AS "userName", w.id AS "workspaceId", w.name AS "workspaceName"
     FROM app.session s JOIN app.member u ON u.id = s.member_id JOIN app.workspace w ON w.id = u.workspace_id
     WHERE s.secret_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [hashSecret(secret)],
  );
  return found.rows[0] ?? null;
}

/**
 * The workspace's members, by name, for mentions: M1's members and current account members, together until PR 13.
 * Given the account asking, it leaves out whom they may not see (`visibleMembers`: a guest never sees other guests).
 */
export async function listMembers(pool: pg.Pool, workspaceId: string, viewerId?: string): Promise<Array<{ id: string; name: string }>> {
  const found = await pool.query<{ id: string; name: string; role: Role | null }>(
    `SELECT id, name, NULL AS role FROM app.member WHERE workspace_id = $1
     UNION ALL
     SELECT m.user_id, p.name, m.role FROM app.workspace_member m JOIN app.profile p ON p.user_id = m.user_id WHERE m.workspace_id = $1 AND m.removed_at IS NULL
     ORDER BY name, id`,
    [workspaceId],
  );
  const accounts = found.rows.flatMap((r) => (r.role === null ? [] : [{ workspaceId, userId: r.id, role: r.role, removed: false }]));
  const visible = viewerId === undefined ? null : new Set(visibleMembers(accounts, viewerId).map((m) => m.userId));
  return found.rows.filter((r) => r.role === null || visible === null || visible.has(r.id)).map(({ id, name }) => ({ id, name }));
}

export async function signOut(pool: pg.Pool, secret: string): Promise<void> {
  if (!isSecret(secret)) return;
  await pool.query("UPDATE app.session SET revoked_at = now() WHERE secret_hash = $1 AND revoked_at IS NULL", [hashSecret(secret)]);
}
