import { loadLinkAccess, loadPageAccess, type LinkLevel } from "@workspace/db/access";
import type pg from "pg";
import type { Access, Identity } from "./server.ts";

export { loadLinkAccess, loadPageAccess, MAX_DEPTH, type LinkLevel } from "@workspace/db/access";

/**
 * Who may open a page's body (docs/design/m2-sync.md, "Page bodies"; M2 PR 6a): `packages/access` decides, from the
 * user's membership and role in the page's workspace, never from the token, which names only the user. Owners, admins
 * and members edit; guests see what is shared with them; removed members and strangers get nothing; a trashed page's
 * body is closed to everyone.
 *
 * A Private page opens for its owner alone (M2 PR 8a). The loaders live in `@workspace/db/access`, which the API's
 * attachments use too (M4 PR 1).
 */

/** Whether the user is a guest in the page's workspace, and not removed from it (M2 PR 14d: guests see no other guest). */
export async function loadIsGuest(pool: pg.Pool, userId: string, pageId: string): Promise<boolean> {
  const found = await pool.query(
    "SELECT 1 FROM app.page p JOIN app.workspace_member m ON m.workspace_id = p.workspace_id WHERE p.id = $1 AND m.user_id = $2 AND m.role = 'guest' AND m.removed_at IS NULL",
    [pageId, userId],
  );
  return (found.rowCount ?? 0) > 0;
}

/** The guest check `startPageServer` takes, over Postgres. */
export function memberIsGuest(pool: pg.Pool): (userId: string, pageId: string) => Promise<boolean> {
  return (userId, pageId) => loadIsGuest(pool, userId, pageId);
}

/** The access check `startPageServer` takes, over Postgres. */
export function memberAccess(pool: pg.Pool): (identity: Identity, pageId: string) => Promise<Access> {
  return ({ userId }, pageId) => loadPageAccess(pool, userId, pageId);
}

/** The link check `startPageServer` takes, over Postgres. */
export const linkViewAccess =
  (pool: pg.Pool): ((linkId: string, pageId: string) => Promise<LinkLevel>) =>
  (linkId, pageId) =>
    loadLinkAccess(pool, linkId, pageId);
