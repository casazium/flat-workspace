import { isDisplayName } from "@workspace/tokens";
import { MAX_WORKSPACES_PER_USER, type Role } from "@workspace/access";
import { createHash } from "node:crypto";
import type pg from "pg";
import { InviteError } from "./invites.ts";
import { checkSeat } from "./plans/plans.ts";
import { hashSecret, isSecret, newSecret } from "./secrets.ts";
import { refreshGuestRows } from "./upload/guests.ts";
import { lockWorkspaces } from "./upload/store.ts";

/**
 * Accounts' side of workspaces (docs/design/m2-sync.md, "Accounts and tokens"; M2 PR 5a). Better Auth owns the
 * `auth` schema: users, sessions and codes. This file owns what joins an account to workspaces: invites with a role,
 * their redemption, the display name others see (`app.profile`), and memberships (`app.workspace_member`).
 *
 * Joining takes two steps, because sign-up is by invite only:
 *   1. `startRedemption` checks the invite and records a pending redemption, whose secret goes in a short-lived,
 *      httpOnly cookie. While it is pending, a code may be mailed to a new address, and Better Auth may create the
 *      account (the `user.create.before` hook asks `pendingRedemption`).
 *   2. `redeem`, called by the signed-in account, uses one of the invite's uses and adds the membership.
 */
export const REDEMPTION_MINUTES = 30;
/** Code requests allowed per address in an hour, counted whether or not the address has an account (decision 0018). */
export const CODES_PER_HOUR = 5;

/** A refusal with an HTTP status: the API answers it as is. */
export class AccountError extends Error {
  override name = "AccountError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Joined = { workspace: { id: string; name: string }; role: Role };
export type Pending = Joined & { inviteId: string };

// An invite to a deleted workspace can't be used. The deletion revokes them too, so an undo brings none back (M7 PR 4).
const USABLE =
  "i.revoked_at IS NULL AND i.expires_at > now() AND (i.max_uses IS NULL OR i.uses < i.max_uses) AND NOT EXISTS (SELECT 1 FROM app.workspace dw WHERE dw.id = i.workspace_id AND dw.deleted_at IS NOT NULL)";

/** Records a pending redemption of an invite. Returns its secret, which is never stored. */
export async function startRedemption(pool: pg.Pool, inviteSecret: string): Promise<Joined & { secret: string }> {
  if (!isSecret(inviteSecret)) throw new InviteError("this invite link isn't valid");
  const found = await pool.query<{ id: string; workspace_id: string; name: string; role: Role }>(
    `SELECT i.id, i.workspace_id, w.name, i.role FROM app.invite i JOIN app.workspace w ON w.id = i.workspace_id WHERE i.secret_hash = $1 AND ${USABLE}`,
    [hashSecret(inviteSecret)],
  );
  const invite = found.rows[0];
  if (invite === undefined) throw new InviteError("this invite link isn't valid");
  const secret = newSecret();
  await pool.query("INSERT INTO app.invite_redemption (secret_hash, invite_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))", [
    hashSecret(secret),
    invite.id,
    REDEMPTION_MINUTES,
  ]);
  return { secret, workspace: { id: invite.workspace_id, name: invite.name }, role: invite.role };
}

/** The pending redemption for a cookie's secret, if it is unexpired, unused, and its invite can still be used. */
export async function pendingRedemption(pool: pg.Pool | pg.PoolClient, secret: string | undefined, lock = false): Promise<Pending | null> {
  if (!isSecret(secret)) return null;
  const found = await pool.query<{ invite_id: string; workspace_id: string; name: string; role: Role }>(
    `SELECT r.invite_id, i.workspace_id, w.name, i.role FROM app.invite_redemption r JOIN app.invite i ON i.id = r.invite_id JOIN app.workspace w ON w.id = i.workspace_id
     WHERE r.secret_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND ${USABLE}${lock ? " FOR UPDATE OF r, i" : ""}`,
    [hashSecret(secret)],
  );
  const row = found.rows[0];
  return row === undefined ? null : { inviteId: row.invite_id, workspace: { id: row.workspace_id, name: row.name }, role: row.role };
}

/**
 * Redeems a pending invite for a signed-in account, all or nothing: one use of the invite, the display name if one is
 * given (it is required the first time), and the membership. A current member keeps their role and uses nothing; a
 * removed member comes back with the invite's role, and their Private pages with them.
 */
export async function redeem(pool: pg.Pool, secret: string | undefined, userId: string, name?: string): Promise<Joined> {
  const display = name?.trim();
  if (display !== undefined && !isDisplayName(display)) throw new RangeError("a name is visible text of at most 100 characters");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pending = await pendingRedemption(client, secret, true);
    if (pending === null) throw new InviteError("this invite has expired or was already used; open the invite link again");
    const done = () => client.query("UPDATE app.invite_redemption SET used_at = now() WHERE secret_hash = $1", [hashSecret(secret!)]);
    // Serializes joins by one account, so two redemptions can't both pass the workspace cap; then the workspace's access
    // lock, since a membership decides access (docs/design/m2-sync.md, "Concurrency"). Always in this order, and
    // nothing takes the account lock while holding a workspace's, so the two can't deadlock.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.member:' || $1))", [userId]);
    await lockWorkspaces(client, [pending.workspace.id]);
    const current = await client.query<{ role: Role }>("SELECT role FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2 AND removed_at IS NULL", [
      pending.workspace.id,
      userId,
    ]);
    if (current.rows[0] !== undefined) {
      if (display !== undefined) await setProfile(client, userId, display);
      await done();
      await client.query("COMMIT");
      return { workspace: pending.workspace, role: current.rows[0].role };
    }
    const count = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM app.workspace_member WHERE user_id = $1 AND removed_at IS NULL", [userId]);
    if (count.rows[0]!.n >= MAX_WORKSPACES_PER_USER) throw new AccountError(409, `an account can be in at most ${MAX_WORKSPACES_PER_USER} workspaces`);
    // The plan's member cap (M7 PR 1), under the workspace's lock, so two joins can't both take the last seat. A guest
    // takes none, and someone removed comes back as a new member would.
    const seat = await checkSeat(client, pending.workspace.id, pending.role, null);
    if (seat !== null) throw new AccountError(409, seat);
    if (display !== undefined) await setProfile(client, userId, display);
    else if ((await client.query("SELECT 1 FROM app.profile WHERE user_id = $1", [userId])).rowCount === 0) throw new RangeError("choose the name others will see");
    // Guarded as well as locked: the use is counted only while the invite can still be used.
    const used = await client.query(`UPDATE app.invite i SET uses = uses + 1 WHERE i.id = $1 AND ${USABLE}`, [pending.inviteId]);
    if (used.rowCount !== 1) throw new InviteError("this invite has expired or was already used; open the invite link again");
    await client.query(
      `INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, removed_at = NULL, removed_reason = NULL`,
      [pending.workspace.id, userId, pending.role],
    );
    await restoreGuestRows(client, pending.workspace.id, userId);
    await done();
    await client.query("COMMIT");
    return { workspace: pending.workspace, role: pending.role };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A removed person's shares are kept (decision 0021), so a guest who comes back sees those pages again: their guest
 * rows are rebuilt from the shares. A Refusal (a guest-table cap) rolls the join back. Nothing to do without shares.
 */
async function restoreGuestRows(client: pg.PoolClient, workspaceId: string, userId: string): Promise<void> {
  const shared = await client.query("SELECT 1 FROM app.page_share s JOIN app.page p ON p.id = s.page_id WHERE s.user_id = $1 AND p.workspace_id = $2 LIMIT 1", [
    userId,
    workspaceId,
  ]);
  if (shared.rowCount === 0) return;
  // Every page of the workspace: a share reaches the pages under it, and loading the world reads them all anyway.
  const pages = await client.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1", [workspaceId]);
  await refreshGuestRows(client, workspaceId, pages.rows.map((r) => r.id));
}

async function setProfile(client: pg.PoolClient, userId: string, name: string): Promise<void> {
  await client.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = excluded.name", [userId, name]);
}

/**
 * What this server can do that an earlier one couldn't, for an app that may be newer than it: an upload naming a table the
 * server doesn't know is refused whole, so the app offers only what's listed.
 */
export const FEATURES = ["favorites"] as const;
export type Account = { user: { id: string; email: string; name: string | null }; workspaces: Array<{ id: string; name: string; role: Role }>; features: readonly string[] };

/** A signed-in account: who they are and the workspaces they are a current member of, by name. */
export async function account(pool: pg.Pool, userId: string, email: string): Promise<Account> {
  const profile = await pool.query<{ name: string }>("SELECT name FROM app.profile WHERE user_id = $1", [userId]);
  const workspaces = await pool.query<{ id: string; name: string; role: Role }>(
    `SELECT w.id, w.name, m.role FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id
     WHERE m.user_id = $1 AND m.removed_at IS NULL ORDER BY w.name, w.id`,
    [userId],
  );
  return { user: { id: userId, email, name: profile.rows[0]?.name ?? null }, workspaces: workspaces.rows, features: FEATURES };
}

/** An account in one workspace: who they are, where, and their role there. */
export type Session = { userId: string; userName: string; workspaceId: string; workspaceName: string };

/** The account's session in one workspace, for routes scoped to it, or null if they aren't a current member of it. */
export async function memberSession(pool: pg.Pool, userId: string, workspaceId: string): Promise<(Session & { role: Role }) | null> {
  const found = await pool.query<Session & { role: Role }>(
    `SELECT m.user_id AS "userId", p.name AS "userName", w.id AS "workspaceId", w.name AS "workspaceName", m.role
     FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id JOIN app.profile p ON p.user_id = m.user_id
     WHERE m.user_id = $1 AND m.workspace_id = $2 AND m.removed_at IS NULL`,
    [userId, workspaceId],
  );
  return found.rows[0] ?? null;
}

/** Whether an account exists for an address (Better Auth stores addresses in lower case). */
export async function hasAccount(pool: pg.Pool, email: string): Promise<boolean> {
  return (await pool.query('SELECT 1 FROM auth."user" WHERE email = $1', [email.trim().toLowerCase()])).rowCount === 1;
}

const emailHash = (email: string): string => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

/**
 * Counts a code request for an address and says whether it is within the hourly limit. Every address is counted the
 * same way, so the answer reveals nothing about accounts. Only a hash of the address is kept, and only for an hour.
 */
export async function allowCodeRequest(pool: pg.Pool, email: string): Promise<boolean> {
  const hash = emailHash(email);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.code:' || $1))", [hash]);
    await client.query("DELETE FROM app.code_request WHERE email_hash = $1 AND requested_at <= now() - interval '1 hour'", [hash]);
    const recent = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM app.code_request WHERE email_hash = $1", [hash]);
    const allowed = recent.rows[0]!.n < CODES_PER_HOUR;
    if (allowed) await client.query("INSERT INTO app.code_request (email_hash) VALUES ($1)", [hash]);
    await client.query("COMMIT");
    return allowed;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
