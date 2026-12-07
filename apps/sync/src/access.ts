import { bodyAccess, makeWorld, viewOf, type Level, type Member, type Page, type Role, type Scope, type Share } from "@workspace/access";
import type pg from "pg";
import type { Access, Identity } from "./server.ts";

/**
 * Who may open a page's body (docs/design/m2-sync.md, "Page bodies"; M2 PR 6a): `packages/access` decides, from the
 * user's membership and role in the page's workspace, never from the token, which names only the user. Owners, admins
 * and members edit; guests see what is shared with them; removed members and strangers get nothing; a trashed page's
 * body is closed to everyone.
 *
 * It loads only what the decision reads: the page and its ancestors with their sections, the user's own shares on any
 * of them (a share reaches every page under it), and the user's own membership row. A Private page opens for its owner
 * alone (M2 PR 8a).
 */

/** Deeper than any real tree; a longer chain means a cycle the server failed to prevent, and stops the walk. */
export const MAX_DEPTH = 1_000;

type PageRow = {
  id: string;
  workspace_id: string;
  scope: Scope;
  owner_id: string | null;
  created_by: string | null;
  parent_id: string | null;
  title: string;
  icon: string | null;
  sort_key: string;
  trashed_at: Date | null;
};

export async function loadPageAccess(pool: pg.Pool, userId: string, pageId: string): Promise<Access> {
  const chain = await pool.query<PageRow>(
    `WITH RECURSIVE up (id, workspace_id, scope, owner_id, created_by, parent_id, title, icon, sort_key, trashed_at, depth) AS (
       SELECT id, workspace_id, scope, owner_id, created_by, parent_id, title, icon, sort_key, trashed_at, 1 FROM app.page WHERE id = $1
       UNION ALL
       SELECT p.id, p.workspace_id, p.scope, p.owner_id, p.created_by, p.parent_id, p.title, p.icon, p.sort_key, p.trashed_at, up.depth + 1
       FROM app.page p JOIN up ON p.id = up.parent_id WHERE up.depth < $2
     )
     SELECT id, workspace_id, scope, owner_id, created_by, parent_id, title, icon, sort_key, trashed_at FROM up`,
    [pageId, MAX_DEPTH],
  );
  const page = chain.rows[0];
  if (page === undefined) return "none";
  const membership = await pool.query<{ role: Role; removed: boolean }>(
    "SELECT role, removed_at IS NOT NULL AS removed FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2",
    [page.workspace_id, userId],
  );
  const pages: Page[] = chain.rows
    // A parent in another workspace would be corrupt data; it can't lend access across workspaces.
    .filter((row) => row.workspace_id === page.workspace_id)
    .map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      scope: row.scope,
      ownerId: row.owner_id,
      createdBy: row.created_by,
      parentId: row.parent_id,
      title: row.title,
      icon: row.icon,
      sortKey: row.sort_key,
      trashedAt: row.trashed_at === null ? null : row.trashed_at.toISOString(),
    }));
  const shares = await pool.query<{ page_id: string; level: Level }>("SELECT page_id, level FROM app.page_share WHERE user_id = $1 AND page_id = ANY($2)", [
    userId,
    pages.map((p) => p.id),
  ]);
  const members: Member[] = membership.rows.map((m) => ({ workspaceId: page.workspace_id, userId, role: m.role, removed: m.removed }));
  const own: Share[] = shares.rows.map((s) => ({ pageId: s.page_id, userId, level: s.level }));
  return bodyAccess(viewOf(makeWorld({ pages, members, shares: own })), userId, pageId);
}

/** The access check `startPageServer` takes, over Postgres. */
export function memberAccess(pool: pg.Pool): (identity: Identity, pageId: string) => Promise<Access> {
  return ({ userId }, pageId) => loadPageAccess(pool, userId, pageId);
}
