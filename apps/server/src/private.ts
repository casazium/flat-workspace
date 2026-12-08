import type pg from "pg";
import { lockWorkspaces } from "./upload/store.ts";

/**
 * A removed member's Private pages are kept, seen by no one, for PRIVATE_KEEP_DAYS, so they come back if the member is
 * invited back; then they are deleted (docs/design/m2-sync.md, decision 6; M2 PR 8c). Their bodies, updates and
 * history go with them by cascade. Nothing else refers to a Private page: it can't be shared or linked.
 */
export const PRIVATE_KEEP_DAYS = 30;

/**
 * Deletes the Private pages of every member removed more than `days` ago, one workspace at a time under its access
 * lock, so a re-invite redeemed at the same moment either brings the pages back or finds them gone, never half. The
 * removal is checked again under the lock. Returns how many pages were deleted. Safe to run on several servers at once.
 */
export async function purgeRemovedPrivate(pool: pg.Pool, { days = PRIVATE_KEEP_DAYS } = {}): Promise<number> {
  const due = await pool.query<{ workspace_id: string }>(
    `SELECT DISTINCT m.workspace_id FROM app.workspace_member m
     WHERE m.removed_at < now() - make_interval(days => $1)
       AND EXISTS (SELECT 1 FROM app.page p WHERE p.scope_id = m.user_id AND p.workspace_id = m.workspace_id)
     ORDER BY m.workspace_id`,
    [days],
  );
  let total = 0;
  for (const { workspace_id: workspaceId } of due.rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockWorkspaces(client, [workspaceId]);
      const deleted = await client.query(
        `DELETE FROM app.page p USING app.workspace_member m
         WHERE p.workspace_id = $1 AND p.scope = 'private' AND m.workspace_id = p.workspace_id AND m.user_id = p.owner_id
           AND m.removed_at < now() - make_interval(days => $2)`,
        [workspaceId, days],
      );
      await client.query("COMMIT");
      total += deleted.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return total;
}
