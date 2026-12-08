import { notifyAccess } from "@workspace/db";
import type pg from "pg";
import { keyAfter } from "@workspace/schema/order";
import { newId } from "./secrets.ts";
import { refreshGuestRows } from "./upload/guests.ts";
import { lockWorkspaces } from "./upload/store.ts";

/**
 * The page list for M1 (docs/design/m1-editor.md, PR 4). Every function takes the caller's workspace and touches only
 * its workspace pages, so a page of another workspace, or in someone's Private section (M2 PR 8a), looks the same as
 * one that doesn't exist. Private pages are written only through the upload endpoint. Creating a page writes only its
 * row: `apps/sync` creates the body when the page is first opened.
 *
 * Every write runs under the workspace's access lock and brings the guest rows of the pages it changed up to date in
 * the same transaction (M2 PR 8b), as the upload endpoint does, so a guest's view never goes stale.
 */
export type Page = {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  sortKey: string;
  trashedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export class PageNotFound extends Error {
  override name = "PageNotFound";
}

const COLUMNS = `id, parent_id AS "parentId", title, icon, sort_key AS "sortKey", trashed_at AS "trashedAt", created_at AS "createdAt", updated_at AS "updatedAt"`;
const BYTE_ORDER = `sort_key COLLATE "C"`;

/** The workspace's pages, parents before children and siblings in order; or its trash, most recently trashed first. */
export async function listPages(pool: pg.Pool, workspaceId: string, { trashed = false } = {}): Promise<Page[]> {
  const sql = trashed
    ? `SELECT ${COLUMNS} FROM app.page WHERE workspace_id = $1 AND scope = 'workspace' AND trashed_at IS NOT NULL ORDER BY trashed_at DESC, ${BYTE_ORDER}, id`
    : `SELECT ${COLUMNS} FROM app.page WHERE workspace_id = $1 AND scope = 'workspace' AND trashed_at IS NULL ORDER BY parent_id NULLS FIRST, ${BYTE_ORDER}, id`;
  return (await pool.query<Page>(sql, [workspaceId])).rows;
}

/** Runs `write` in a transaction under the workspace's access lock, then refreshes the guest rows of the pages it names. */
async function withAccess<T>(pool: pg.Pool, workspaceId: string, write: (db: pg.PoolClient) => Promise<{ result: T; pages: readonly string[] }>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockWorkspaces(client, [workspaceId]);
    const { result, pages } = await write(client);
    await refreshGuestRows(client, workspaceId, pages);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function lastKey(db: pg.Pool | pg.PoolClient, workspaceId: string, parentId: string | null): Promise<string | null> {
  const found = await db.query<{ sort_key: string }>(
    `SELECT sort_key FROM app.page WHERE workspace_id = $1 AND parent_id IS NOT DISTINCT FROM $2 ORDER BY ${BYTE_ORDER} DESC LIMIT 1`,
    [workspaceId, parentId],
  );
  return found.rows[0]?.sort_key ?? null;
}

export type NewPage = { title?: string; icon?: string | null; parentId?: string | null };
/** The account that creates a page, recorded so it may later move the page into its Private section; M1's sessions have none. */
export type Creator = string | null;

/** Adds a page after its last sibling. A parent must be a page of this workspace that isn't trashed. */
export async function createPage(pool: pg.Pool, workspaceId: string, { title = "", icon = null, parentId = null }: NewPage = {}, createdBy: Creator = null): Promise<Page> {
  return withAccess(pool, workspaceId, async (db) => {
    if (parentId !== null) {
      const parent = await db.query("SELECT 1 FROM app.page WHERE id = $1 AND workspace_id = $2 AND scope = 'workspace' AND trashed_at IS NULL", [parentId, workspaceId]);
      if (parent.rowCount === 0) throw new PageNotFound("parent page not found");
    }
    const sortKey = keyAfter(await lastKey(db, workspaceId, parentId));
    const created = await db.query<Page>(
      `INSERT INTO app.page (id, workspace_id, parent_id, title, icon, sort_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
      [newId("p"), workspaceId, parentId, title, icon, sortKey, createdBy],
    );
    const page = created.rows[0]!;
    return { result: page, pages: [page.id] };
  });
}

export type PageChange = { title?: string; icon?: string | null };

/** Renames a page or changes its icon. Trashed pages are read-only until restored. */
export async function updatePage(pool: pg.Pool, workspaceId: string, id: string, change: PageChange): Promise<Page> {
  return withAccess(pool, workspaceId, async (db) => {
    const updated = await db.query<Page>(
      `UPDATE app.page SET title = COALESCE($3, title), icon = CASE WHEN $4 THEN $5 ELSE icon END, updated_at = now()
       WHERE id = $1 AND workspace_id = $2 AND scope = 'workspace' AND trashed_at IS NULL RETURNING ${COLUMNS}`,
      [id, workspaceId, change.title ?? null, "icon" in change, change.icon ?? null],
    );
    if (updated.rowCount === 0) throw new PageNotFound("page not found");
    return { result: updated.rows[0]!, pages: [id] };
  });
}

/**
 * Moves a page and every page under it to the trash, with one timestamp, and returns their ids. Pages under it that
 * were already trashed keep their own timestamp, so restoring this page doesn't bring them back. A trashed page's body
 * is closed to everyone, so the same transaction tells apps/sync to re-check the connections to these pages.
 */
export async function trashPage(pool: pg.Pool, workspaceId: string, id: string): Promise<string[]> {
  return withAccess(pool, workspaceId, async (client) => {
    const trashed = await client.query<{ id: string }>(
      `WITH RECURSIVE tree AS (
         SELECT id FROM app.page WHERE id = $1 AND workspace_id = $2 AND scope = 'workspace' AND trashed_at IS NULL
         UNION
         SELECT p.id FROM app.page p JOIN tree t ON p.parent_id = t.id WHERE p.trashed_at IS NULL
       )
       UPDATE app.page SET trashed_at = now(), updated_at = now() WHERE id IN (SELECT id FROM tree) RETURNING id`,
      [id, workspaceId],
    );
    if (trashed.rowCount === 0) throw new PageNotFound("page not found");
    const ids = trashed.rows.map((r) => r.id);
    await notifyAccess(client, { pages: ids });
    return { result: ids, pages: ids };
  });
}

/**
 * Restores a trashed page and the pages trashed with it, and returns their ids. If its parent is still in the trash,
 * the page comes back at the top level, after the last top-level page.
 */
export async function restorePage(pool: pg.Pool, workspaceId: string, id: string): Promise<string[]> {
  return withAccess(pool, workspaceId, async (client) => {
    const found = await client.query<{ parent_trashed: boolean }>(
      `SELECT p.parent_id IS NOT NULL AND parent.trashed_at IS NOT NULL AS parent_trashed
       FROM app.page p LEFT JOIN app.page parent ON parent.id = p.parent_id
       WHERE p.id = $1 AND p.workspace_id = $2 AND p.scope = 'workspace' AND p.trashed_at IS NOT NULL FOR UPDATE OF p`,
      [id, workspaceId],
    );
    if (found.rowCount === 0) throw new PageNotFound("page not found in the trash");
    const restored = await client.query<{ id: string }>(
      `WITH RECURSIVE root AS (SELECT id, trashed_at FROM app.page WHERE id = $1),
       tree AS (
         SELECT id FROM root
         UNION
         SELECT p.id FROM app.page p JOIN tree t ON p.parent_id = t.id JOIN root ON p.trashed_at = root.trashed_at
       )
       UPDATE app.page SET trashed_at = NULL, updated_at = now() WHERE id IN (SELECT id FROM tree) RETURNING id`,
      [id],
    );
    if (found.rows[0]!.parent_trashed) {
      const sortKey = keyAfter(await lastKey(client, workspaceId, null));
      await client.query("UPDATE app.page SET parent_id = NULL, sort_key = $2 WHERE id = $1", [id, sortKey]);
    }
    const ids = restored.rows.map((r) => r.id);
    return { result: ids, pages: ids };
  });
}
