import { bodyAccess, linkAccess, makeWorld, viewOf, type Access, type Level, type Link, type Member, type Page, type Role, type Scope, type Share } from "@workspace/access";
import type pg from "pg";

/**
 * Who may read or change a page, decided from Postgres by `packages/access` (docs/design/m2-sync.md, "Page bodies"; M2
 * PR 6a). It loads only what the decision reads: the page and its ancestors with their sections, the user's own shares on
 * any of them (a share reaches every page under it), and the user's own membership row. The sync service opens page
 * bodies with it, and the API serves attachments with it (M4 PR 1), so both decide the same way.
 */

/** A pool, or a client in a transaction. */
export type Queryable = Pick<pg.ClientBase, "query">;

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
async function pageChain(pool: Queryable, pageId: string): Promise<Page[]> {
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

/** `pool` may be one client, so the answer can be read inside a transaction that holds the workspace's access lock. */
export async function loadPageAccess(pool: Queryable, userId: string, pageId: string): Promise<Access> {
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

/**
 * What a read-only link gives on a page; the page it was made on, which its viewers' notices name; and who made it,
 * whose own notices concern its viewers too, since a link works only while its maker may make links.
 */
export type LinkLevel = { level: Access; root: string | null; maker: string | null };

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
  if (row === undefined) return { level: "none", root: null, maker: null };
  const link: Link = { id: linkId, pageId: row.page_id, workspaceId: row.workspace_id, createdBy: row.created_by, revoked: row.revoked };
  const pages = await pageChain(pool, pageId);
  const members: Member[] = row.role === null ? [] : [{ workspaceId: row.workspace_id, userId: row.created_by, role: row.role, removed: row.removed === true }];
  const world = makeWorld({ pages, members, links: [link], linksOff: row.links_enabled ? [] : [row.workspace_id] });
  return { level: linkAccess(viewOf(world), link, pageId), root: row.page_id, maker: row.created_by };
}

/** The page a read-only link of the workspace is to; null when there's no such link. What the link may open is loadLinkAccess's to say. */
export async function linkedPage(pool: Queryable, linkId: string, workspaceId: string): Promise<string | null> {
  return (await pool.query<{ page_id: string }>("SELECT page_id FROM app.page_link WHERE id = $1 AND workspace_id = $2", [linkId, workspaceId])).rows[0]?.page_id ?? null;
}

/**
 * `bodyAccess` for every page of a workspace at once, as SQL (M1b PR 2; docs/design/m1b-workspace.md, "Search: the
 * answer"): the ids of the pages in workspace `$1` whose bodies person `$2` may read. A current member reads the
 * workspace's pages; anyone current, their own Private ones (a member made a guest keeps theirs); a current guest, the pages shared with them (their guest rows, which
 * packages/access derives from the shares) and the rows of the databases among them; nobody, a page in the trash.
 * `access.test.ts` holds it equal to `bodyAccess` over random workspaces. Meant to be a `WITH` item, MATERIALIZED, so
 * the workspace's pages are picked out before anything else is looked at.
 */
export const READABLE_PAGES_SQL = `
  SELECT p.id FROM app.workspace_member m JOIN app.page p ON p.workspace_id = m.workspace_id
   WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.removed_at IS NULL
     AND p.trashed_at IS NULL AND ((m.role <> 'guest' AND p.scope = 'workspace') OR p.owner_id = $2)
  UNION ALL
  SELECT p.id FROM app.workspace_member m JOIN app.guest_page g ON g.workspace_id = m.workspace_id AND g.user_id = m.user_id JOIN app.page p ON p.id = g.page_id
   WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.removed_at IS NULL AND m.role = 'guest'
     AND p.workspace_id = $1 AND p.scope = 'workspace' AND p.trashed_at IS NULL AND p.kind <> 'row'
  UNION ALL
  SELECT r.id FROM app.workspace_member m JOIN app.guest_page g ON g.workspace_id = m.workspace_id AND g.user_id = m.user_id
     JOIN app.page d ON d.id = g.page_id AND d.kind = 'database' JOIN app.page r ON r.parent_id = d.id AND r.kind = 'row'
   WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.removed_at IS NULL AND m.role = 'guest'
     AND r.workspace_id = $1 AND r.scope = 'workspace' AND r.trashed_at IS NULL`;

/** The ids of the pages in the workspace whose bodies the person may read, as READABLE_PAGES_SQL finds them. */
export async function readablePages(pool: Queryable, workspaceId: string, userId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(`${READABLE_PAGES_SQL} ORDER BY 1`, [workspaceId, userId]);
  return rows.map((r) => r.id);
}
