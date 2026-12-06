import type pg from "pg";

/**
 * The derived guest table (docs/design/m2-sync.md, "The guest table"): one row per page a guest can see,
 * with the sidebar's columns. A guest sees a shared page and everything under it, at the highest level
 * shared on the page or any ancestor. Private pages are never shared.
 */

/**
 * The rows guests should have, for the pages in `pages` (a SQL subquery yielding page ids, given $1 as
 * the workspace id and $2 as its argument). Walks each page's ancestors for shares to guests.
 */
const desired = (pages: string) => `
  WITH RECURSIVE target AS (${pages}),
  anc AS (
    SELECT t.id AS page_id, t.id AS anc_id FROM target t
    UNION ALL
    SELECT a.page_id, p.parent_id FROM anc a JOIN page p ON p.id = a.anc_id WHERE p.parent_id IS NOT NULL),
  lvl AS (
    SELECT a.page_id, s.user_id, max(CASE s.level WHEN 'edit' THEN 2 ELSE 1 END) AS l
      FROM anc a
      JOIN page_share s ON s.page_id = a.anc_id
      JOIN member m ON m.user_id = s.user_id AND m.workspace_id = $1 AND m.role = 'guest'
     GROUP BY a.page_id, s.user_id)
  SELECT lvl.user_id || ':' || p.id AS id, lvl.user_id, p.id AS page_id, p.workspace_id,
         CASE lvl.l WHEN 2 THEN 'edit' ELSE 'view' END AS level,
         p.title, p.icon, p.parent_id, p.sort_key, p.trashed_at
    FROM lvl JOIN page p ON p.id = lvl.page_id
   WHERE p.scope = 'workspace'`;

const SYNC = (scope: string) => `
  WITH want AS (${desired(scope)}),
  gone AS (
    DELETE FROM guest_page g
     WHERE g.page_id IN (${scope})
       AND NOT EXISTS (SELECT 1 FROM want w WHERE w.id = g.id)
     RETURNING 1),
  put AS (
    INSERT INTO guest_page (id, user_id, page_id, workspace_id, level, title, icon, parent_id, sort_key, trashed_at)
    SELECT * FROM want
    ON CONFLICT (id) DO UPDATE SET
      level = EXCLUDED.level, title = EXCLUDED.title, icon = EXCLUDED.icon, parent_id = EXCLUDED.parent_id,
      sort_key = EXCLUDED.sort_key, trashed_at = EXCLUDED.trashed_at
    WHERE (guest_page.level, guest_page.title, guest_page.icon, guest_page.parent_id, guest_page.sort_key, guest_page.trashed_at)
      IS DISTINCT FROM (EXCLUDED.level, EXCLUDED.title, EXCLUDED.icon, EXCLUDED.parent_id, EXCLUDED.sort_key, EXCLUDED.trashed_at)
    RETURNING 1)
  SELECT (SELECT count(*) FROM gone)::int AS removed, (SELECT count(*) FROM put)::int AS written`;

const ONE = "SELECT id FROM page WHERE id = $2 AND workspace_id = $1";
const SUBTREE = "SELECT id FROM subtree($2) s WHERE $1::text IS NOT NULL";

export type Refresh = { removed: number; written: number };

/**
 * Bring guest_page up to date for one page, or for it and everything under it (after a move, a share
 * change, or a change of section). Writes only rows that change, so PowerSync replicates only those.
 */
export async function refreshGuestPages(tx: pg.ClientBase, workspaceId: string, pageId: string, { subtree }: { subtree: boolean }): Promise<Refresh> {
  const { rows } = await tx.query<Refresh>(SYNC(subtree ? SUBTREE : ONE), [workspaceId, pageId]);
  return rows[0]!;
}

export type Role = "owner" | "admin" | "member" | "guest";

/**
 * Change a user's role in a workspace, or remove them (null), and bring their guest_page rows up to date:
 * a guest promoted to member loses them (they now read `page`), a member made a guest gains rows for the
 * pages shared with them. Shares are kept, so a later change back restores the same access.
 * Caller holds the workspace lock.
 */
export async function setRole(tx: pg.ClientBase, workspaceId: string, userId: string, role: Role | null): Promise<Refresh> {
  if (role === null) await tx.query("DELETE FROM member WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
  else {
    await tx.query(
      "INSERT INTO member (workspace_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role",
      [workspaceId, userId, role],
    );
  }
  const { rows } = await tx.query<{ page_id: string }>(
    "SELECT DISTINCT s.page_id FROM page_share s JOIN page p ON p.id = s.page_id WHERE s.user_id = $1 AND p.workspace_id = $2 ORDER BY 1",
    [userId, workspaceId],
  );
  const total: Refresh = { removed: 0, written: 0 };
  for (const { page_id } of rows) {
    const r = await refreshGuestPages(tx, workspaceId, page_id, { subtree: true });
    total.removed += r.removed;
    total.written += r.written;
  }
  return total;
}

/** Share a page with a user, or change the level; null removes the share. Caller holds the workspace lock. */
export async function setShare(tx: pg.ClientBase, workspaceId: string, pageId: string, userId: string, level: "view" | "edit" | null): Promise<Refresh> {
  if (level === null) await tx.query("DELETE FROM page_share WHERE page_id = $1 AND user_id = $2", [pageId, userId]);
  else {
    await tx.query(
      "INSERT INTO page_share (page_id, user_id, level) VALUES ($1, $2, $3) ON CONFLICT (page_id, user_id) DO UPDATE SET level = EXCLUDED.level",
      [pageId, userId, level],
    );
  }
  return refreshGuestPages(tx, workspaceId, pageId, { subtree: true });
}

export type GuestRow = { id: string; user_id: string; page_id: string; level: string; title: string; parent_id: string | null; sort_key: string; trashed: boolean };

/** guest_page as stored, in the oracle's shape (oracle.ts), for comparison. */
export async function actualGuestPages(db: pg.ClientBase, workspaceId: string): Promise<GuestRow[]> {
  const { rows } = await db.query<GuestRow>(
    `SELECT id, user_id, page_id, level, title, parent_id, sort_key, trashed_at IS NOT NULL AS trashed
       FROM guest_page WHERE workspace_id = $1 ORDER BY id COLLATE "C"`,
    [workspaceId],
  );
  return rows;
}
