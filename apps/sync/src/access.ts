import { bodyAccess, linkAccess, makeWorld, viewOf, type Level, type Link, type Member, type Page, type Role, type Scope, type Share } from "@workspace/access";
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

/** The page and its ancestors, nearest first, as `packages/access` reads them; empty if the page doesn't exist. */
async function pageChain(pool: pg.Pool, pageId: string): Promise<Page[]> {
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
  if (page === undefined) return [];
  return chain.rows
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
}

export async function loadPageAccess(pool: pg.Pool, userId: string, pageId: string): Promise<Access> {
  const pages = await pageChain(pool, pageId);
  const page = pages[0];
  if (page === undefined) return "none";
  const membership = await pool.query<{ role: Role; removed: boolean }>(
    "SELECT role, removed_at IS NOT NULL AS removed FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2",
    [page.workspaceId, userId],
  );
  const shares = await pool.query<{ page_id: string; level: Level }>("SELECT page_id, level FROM app.page_share WHERE user_id = $1 AND page_id = ANY($2)", [
    userId,
    pages.map((p) => p.id),
  ]);
  const members: Member[] = membership.rows.map((m) => ({ workspaceId: page.workspaceId, userId, role: m.role, removed: m.removed }));
  const own: Share[] = shares.rows.map((s) => ({ pageId: s.page_id, userId, level: s.level }));
  return bodyAccess(viewOf(makeWorld({ pages, members, shares: own })), userId, pageId);
}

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

/** What a read-only link gives on a page, and the page it was made on, which its viewers' notices name. */
export type LinkLevel = { level: Access; root: string | null };

/**
 * What a read-only link's viewer may open (M2 PR 12b): `view` on the linked page and its subpages, decided by
 * `packages/access`'s `linkAccess` from the link, its maker's membership, the workspace's switch and the page's
 * ancestors. A link that doesn't exist gives nothing.
 */
export async function loadLinkAccess(pool: pg.Pool, linkId: string, pageId: string): Promise<LinkLevel> {
  const found = await pool.query<{ page_id: string; workspace_id: string; created_by: string; revoked: boolean; links_enabled: boolean; role: Role | null; removed: boolean | null }>(
    `SELECT l.page_id, l.workspace_id, l.created_by, l.revoked_at IS NOT NULL AS revoked, w.links_enabled, m.role, m.removed_at IS NOT NULL AS removed
     FROM app.page_link l JOIN app.workspace w ON w.id = l.workspace_id
     LEFT JOIN app.workspace_member m ON m.workspace_id = l.workspace_id AND m.user_id = l.created_by
     WHERE l.id = $1`,
    [linkId],
  );
  const row = found.rows[0];
  if (row === undefined) return { level: "none", root: null };
  const link: Link = { id: linkId, pageId: row.page_id, workspaceId: row.workspace_id, createdBy: row.created_by, revoked: row.revoked };
  const pages = await pageChain(pool, pageId);
  const members: Member[] = row.role === null ? [] : [{ workspaceId: row.workspace_id, userId: row.created_by, role: row.role, removed: row.removed === true }];
  const world = makeWorld({ pages, members, links: [link], linksOff: row.links_enabled ? [] : [row.workspace_id] });
  return { level: linkAccess(viewOf(world), link, pageId), root: row.page_id };
}

/** The link check `startPageServer` takes, over Postgres. */
export const linkViewAccess =
  (pool: pg.Pool): ((linkId: string, pageId: string) => Promise<LinkLevel>) =>
  (linkId, pageId) =>
    loadLinkAccess(pool, linkId, pageId);
