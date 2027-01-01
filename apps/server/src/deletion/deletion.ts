import { notifyAccess } from "@workspace/db";
import { sameWorkspaceName } from "@workspace/schema/workspace-name";
import type pg from "pg";
import { isLive } from "../plans/plans.ts";
import { Refusal } from "../upload/changes.ts";
import { refreshGuestRows } from "../upload/guests.ts";
import { lockWorkspaces } from "../upload/store.ts";
import { codeIdentifiers } from "../verification.ts";

/**
 * Deleting a workspace and an account (M7 PR 4; docs/design/m7-beta.md, "Deleting a workspace and an account";
 * decision 0092).
 *
 * - **A workspace** is deleted at once for everyone: its memberships are marked removed, with the reason
 *   `workspace_deleted`, so the paths a removal already takes stop sync, the page service, tokens, OAuth grants, Slack
 *   and email, and every device purges its copy. It is kept, seen by no one, for WORKSPACE_KEEP_DAYS, so the operator
 *   can undo it; then the nightly purge deletes it and everything that cascades from it.
 * - **An account** goes at once, with what only it had (its Private pages, sessions, tokens and settings). What it wrote
 *   in workspaces stays, credited to "a deleted account". Its read-only links pass to an owner first.
 *
 * Stripe is the caller's: these functions change the database only, and say which workspaces were deleted.
 */
export const WORKSPACE_KEEP_DAYS = 30;
/** How recent a sign-in must be to delete an account. */
export const FRESH_SIGN_IN_MINUTES = 10;

export class DeletionRefusal extends Error {
  override name = "DeletionRefusal";
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

type Client = pg.PoolClient;

async function inTransaction<T>(pool: pg.Pool, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** The ids of a workspace's pages, for the guest table, which is rebuilt from them. */
async function pagesOf(client: Client, workspaceId: string): Promise<string[]> {
  return (await client.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1", [workspaceId])).rows.map((r) => r.id);
}

/**
 * Marks a workspace deleted, under its access lock, which the caller holds: every membership still in it removed with
 * the deletion's reason, its guest rows dropped, its invites revoked, and everyone's devices told. Returns who was in it.
 */
async function markDeleted(client: Client, workspaceId: string, by: string | null): Promise<string[]> {
  await client.query("UPDATE app.workspace SET deleted_at = now(), deleted_by = $2 WHERE id = $1", [workspaceId, by]);
  const removed = await client.query<{ user_id: string }>(
    "UPDATE app.workspace_member SET removed_at = now(), removed_reason = 'workspace_deleted' WHERE workspace_id = $1 AND removed_at IS NULL RETURNING user_id",
    [workspaceId],
  );
  // With nobody in it, no guest sees a page: the rows go, and with them the guests' copies of comments and relations.
  await refreshGuestRows(client, workspaceId, await pagesOf(client, workspaceId));
  await client.query("UPDATE app.invite SET revoked_at = now() WHERE workspace_id = $1 AND revoked_at IS NULL", [workspaceId]);
  const users = removed.rows.map((r) => r.user_id).sort();
  await notifyAccess(client, { workspace: workspaceId });
  if (users.length > 0) await notifyAccess(client, { users });
  return users;
}

/**
 * An owner deletes the workspace, after typing its name (`confirm`, compared as names are stored, case and all). `by` must
 * be one of its owners, checked again under the lock. Returns who was in it.
 */
export async function deleteWorkspace(pool: pg.Pool, workspaceId: string, by: string, confirm: string): Promise<string[]> {
  return inTransaction(pool, async (client) => {
    await lockWorkspaces(client, [workspaceId]);
    const { rows } = await client.query<{ name: string; role: string | null }>(
      `SELECT w.name, m.role FROM app.workspace w
         LEFT JOIN app.workspace_member m ON m.workspace_id = w.id AND m.user_id = $2 AND m.removed_at IS NULL
        WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workspaceId, by],
    );
    const found = rows[0];
    // The same answer for a workspace that doesn't exist, one already deleted and one you aren't in.
    if (found === undefined || found.role === null) throw new DeletionRefusal(404, "no such workspace");
    if (found.role !== "owner") throw new DeletionRefusal(403, "only owners delete a workspace");
    if (!sameWorkspaceName(confirm, found.name)) throw new DeletionRefusal(400, `type the workspace's name exactly to delete it: it's called "${found.name}"`);
    return markDeleted(client, workspaceId, by);
  });
}

/**
 * The operator deletes a workspace (`admin delete-workspace`): one from M1 with no owner to do it, say. As an owner's
 * deletion, kept WORKSPACE_KEEP_DAYS for an undo. Returns who was in it.
 */
export async function operatorDeleteWorkspace(pool: pg.Pool, workspaceId: string): Promise<string[]> {
  return inTransaction(pool, async (client) => {
    await lockWorkspaces(client, [workspaceId]);
    const { rows } = await client.query<{ deleted: boolean }>("SELECT deleted_at IS NOT NULL AS deleted FROM app.workspace WHERE id = $1", [workspaceId]);
    if (rows[0] === undefined) throw new DeletionRefusal(404, `no workspace ${workspaceId}`);
    if (rows[0].deleted) throw new DeletionRefusal(409, `${workspaceId} is already deleted`);
    return markDeleted(client, workspaceId, null);
  });
}

export type Restored = { members: number; deletedAt: Date };

/**
 * The operator's undo, while the workspace is kept: the memberships its deletion removed come back, and nobody else's.
 * Invites stay revoked, the subscription stays cancelled, and tokens and notifications the removal took stay gone.
 *
 * Refused when no membership would come back (everyone's account was deleted since): the workspace would be live,
 * reachable by nobody, and never purged. `force` restores it anyway, for an operator who invites an owner next.
 */
export async function restoreWorkspace(pool: pg.Pool, workspaceId: string, { force = false }: { force?: boolean } = {}): Promise<Restored> {
  return inTransaction(pool, async (client) => {
    await lockWorkspaces(client, [workspaceId]);
    const { rows } = await client.query<{ deleted_at: Date | null }>("SELECT deleted_at FROM app.workspace WHERE id = $1", [workspaceId]);
    if (rows[0] === undefined) throw new DeletionRefusal(404, `no workspace ${workspaceId}: purged, or never made`);
    const deletedAt = rows[0].deleted_at;
    if (deletedAt === null) throw new DeletionRefusal(409, `${workspaceId} isn't deleted`);
    const back = await client.query<{ user_id: string }>(
      "UPDATE app.workspace_member SET removed_at = NULL, removed_reason = NULL WHERE workspace_id = $1 AND removed_reason = 'workspace_deleted' RETURNING user_id",
      [workspaceId],
    );
    if (back.rows.length === 0 && !force) throw new DeletionRefusal(409, `nobody would come back to ${workspaceId}: their accounts are deleted. Restore it with --force, then invite an owner`);
    await client.query("UPDATE app.workspace SET deleted_at = NULL, deleted_by = NULL WHERE id = $1", [workspaceId]);
    // Guests' rows are rebuilt from their shares, which a removal keeps.
    try {
      await refreshGuestRows(client, workspaceId, await pagesOf(client, workspaceId));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      throw new DeletionRefusal(409, `${workspaceId} can't be restored: ${error.message}. One of its guests has been given more elsewhere since; less must be shared with them there first`);
    }
    const users = back.rows.map((r) => r.user_id).sort();
    await notifyAccess(client, { workspace: workspaceId });
    if (users.length > 0) await notifyAccess(client, { users });
    return { members: users.length, deletedAt };
  });
}

/** When a workspace was deleted: null for one that is live or doesn't exist. */
export async function deletedAt(db: Pick<pg.ClientBase, "query">, workspaceId: string): Promise<Date | null> {
  const { rows } = await db.query<{ deleted_at: Date | null }>("SELECT deleted_at FROM app.workspace WHERE id = $1", [workspaceId]);
  return rows[0]?.deleted_at ?? null;
}

/** Whether a workspace is deleted and kept; false for one that is live or doesn't exist. */
export async function isDeleted(db: Pick<pg.ClientBase, "query">, workspaceId: string): Promise<boolean> {
  const { rows } = await db.query<{ deleted: boolean }>("SELECT deleted_at IS NOT NULL AS deleted FROM app.workspace WHERE id = $1", [workspaceId]);
  return rows[0]?.deleted === true;
}

export type PurgeResult = { purged: string[]; waiting: string[] };

/**
 * The nightly purge: workspaces deleted more than `days` before `now` are deleted for good, with everything that
 * cascades from them (pages, bodies, history, rows, comments, attachments' rows, tokens, AI usage, the plan and its
 * Stripe customer). Their files go at the sweep after, since no row uses them. Managed AI's ledger stays (decision 0090).
 *
 * One is held back, and named in `waiting`, while its Stripe subscription is still live (cancelling failed: purging
 * would forget a customer still being charged) or while managed AI it must pay for isn't billed yet (the nightly check
 * puts that on a final invoice, or waives it, first). Each is checked again under its lock.
 */
export async function purgeDeletedWorkspaces(pool: pg.Pool, now: Date = new Date(), days = WORKSPACE_KEEP_DAYS): Promise<PurgeResult> {
  const due = await pool.query<{ id: string }>("SELECT id FROM app.workspace WHERE deleted_at < $1::timestamptz - make_interval(days => $2) ORDER BY id", [now, days]);
  const result: PurgeResult = { purged: [], waiting: [] };
  for (const { id } of due.rows) {
    const done = await inTransaction(pool, async (client) => {
      await lockWorkspaces(client, [id]);
      const { rows } = await client.query<{ due: boolean; live: string | null; unbilled: boolean }>(
        `SELECT w.deleted_at < $2::timestamptz - make_interval(days => $3) AS due,
                (SELECT stripe_status FROM app.workspace_plan p WHERE p.workspace_id = w.id AND p.source = 'stripe') AS live,
                EXISTS (SELECT 1 FROM app.ai_usage u WHERE u.workspace_id = w.id AND u.payer = 'customer' AND u.billed_id IS NULL) AS unbilled
           FROM app.workspace w WHERE w.id = $1`,
        [id, now, days],
      );
      const row = rows[0];
      // Undone, or purged by another server, since the list was read.
      if (row?.due !== true) return null;
      if (isLive(row.live) || row.unbilled) return false;
      await client.query("DELETE FROM app.workspace WHERE id = $1", [id]);
      return true;
    });
    if (done === true) result.purged.push(id);
    if (done === false) result.waiting.push(id);
  }
  return result;
}

/** A workspace an account's deletion is blocked by, or deletes. */
export type WorkspaceRef = { id: string; name: string };

export type AccountPlan = {
  /** Workspaces where they are the only owner and others are in it: someone else must be made owner first. */
  blockers: WorkspaceRef[];
  /** Workspaces where they are the only one left, as an owner: deleted with the account. */
  deletes: WorkspaceRef[];
};

/** What deleting an account would do, read on `db`, which may be the deleting transaction. */
export async function accountPlan(db: Pick<pg.ClientBase, "query">, userId: string): Promise<AccountPlan> {
  const { rows } = await db.query<{ id: string; name: string; others: number; owners: number }>(
    `SELECT w.id, w.name,
            (SELECT count(*)::int FROM app.workspace_member o WHERE o.workspace_id = w.id AND o.user_id <> $1 AND o.removed_at IS NULL) AS others,
            (SELECT count(*)::int FROM app.workspace_member o WHERE o.workspace_id = w.id AND o.user_id <> $1 AND o.removed_at IS NULL AND o.role = 'owner') AS owners
       FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id
      WHERE m.user_id = $1 AND m.removed_at IS NULL AND m.role = 'owner'
      ORDER BY w.name, w.id`,
    [userId],
  );
  return {
    blockers: rows.filter((r) => r.owners === 0 && r.others > 0).map(({ id, name }) => ({ id, name })),
    deletes: rows.filter((r) => r.others === 0).map(({ id, name }) => ({ id, name })),
  };
}

/**
 * Deletes an account. Refused (409) while it is the only owner of a workspace others are in. Otherwise, in one
 * transaction:
 * 1. Workspaces where it is the only one left, as an owner, are deleted, as an owner deleting them would.
 * 2. Its read-only links, revoked ones too, pass to the workspace's longest-standing other owner, or admin without one
 *    (a workspace from M1 may have no owner), as when an owner keeps a leaving member's links. A link with nobody to
 *    pass to goes with the account: its workspace is deleted, or has nobody who could answer for it.
 * 3. The account goes, and with it by cascade its memberships, Private pages, shares, sessions, tokens, OAuth grants,
 *    settings, favorites and notifications. What it wrote keeps its place with no author (decision 0092).
 * Returns the workspaces deleted, for the caller to cancel their subscriptions.
 */
export async function deleteAccount(pool: pg.Pool, userId: string): Promise<WorkspaceRef[]> {
  return inTransaction(pool, async (client) => {
    // The account's lock first, then its workspaces' in byte order, as a join and every upload take them (accounts.ts,
    // upload/store.ts), so none of them can deadlock: "C", since the database's own collation orders differently.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.member:' || $1))", [userId]);
    const { rows: user } = await client.query<{ email: string }>('SELECT email FROM auth."user" WHERE id = $1', [userId]);
    if (user[0] === undefined) throw new DeletionRefusal(404, "no such account");
    const { rows: theirs } = await client.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM (SELECT workspace_id FROM app.workspace_member WHERE user_id = $1
                                 UNION SELECT workspace_id FROM app.page_link WHERE created_by = $1) theirs
        ORDER BY workspace_id COLLATE "C"`,
      [userId],
    );
    await lockWorkspaces(
      client,
      theirs.map((r) => r.workspace_id),
    );
    const plan = await accountPlan(client, userId);
    if (plan.blockers.length > 0) {
      throw new DeletionRefusal(409, `make someone else an owner of ${plan.blockers.map((w) => `"${w.name}"`).join(", ")} first, or remove everyone else from it`);
    }
    for (const w of plan.deletes) await markDeleted(client, w.id, userId);
    const passed = await client.query<{ page_id: string }>(
      `UPDATE app.page_link l SET created_by = heir.user_id
         FROM (
           SELECT DISTINCT ON (m.workspace_id) m.workspace_id, m.user_id FROM app.workspace_member m
            WHERE m.user_id <> $1 AND m.removed_at IS NULL AND m.role IN ('owner', 'admin')
            ORDER BY m.workspace_id, m.role = 'owner' DESC, m.created_at, m.user_id
         ) heir
        WHERE l.created_by = $1 AND l.workspace_id = heir.workspace_id
        RETURNING l.page_id`,
      [userId],
    );
    const gone = await client.query<{ page_id: string }>("SELECT page_id FROM app.page_link WHERE created_by = $1", [userId]);
    // Codes waiting to be used, which Better Auth keys by a hash of the address (verification.ts).
    await client.query("DELETE FROM auth.verification WHERE identifier = ANY($1)", [codeIdentifiers(user[0].email)]);
    // Invites they made would otherwise lose their maker and work as an operator's do.
    await client.query("UPDATE app.invite SET revoked_at = now() WHERE created_by = $1 AND revoked_at IS NULL", [userId]);
    await client.query('DELETE FROM auth."user" WHERE id = $1', [userId]);
    // Open connections are checked again: theirs close, and viewers of links that changed hands or went are re-read.
    await notifyAccess(client, { users: [userId] });
    const pages = [...new Set([...passed.rows, ...gone.rows].map((r) => r.page_id))].sort();
    if (pages.length > 0) await notifyAccess(client, { pages });
    return plan.deletes;
  });
}
