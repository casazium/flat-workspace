import { makeWorld, type GuestRow, type Member, type Page, type Share, type World } from "@workspace/access";
import { notifyAccess } from "@workspace/db";
import type pg from "pg";

/**
 * The upload's reads and writes (M2 PR 8a). Under the workspaces' access locks, `loadWorld` reads everything access is
 * decided from in those workspaces, in a fixed number of queries; `apply.ts` runs every operation against it in memory
 * with `packages/access`; and `flush` writes the difference back in a fixed number of statements. So an upload's query
 * count doesn't grow with its operations (the plan's "round trips, not savepoints, are the cost").
 */

/** Timestamps as ISO text with microseconds, so a trash stamp read back compares equal to itself. */
const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const PAGE_COLUMNS = `id, workspace_id AS "workspaceId", scope, owner_id AS "ownerId", created_by AS "createdBy", parent_id AS "parentId",
  title, icon, sort_key AS "sortKey", ${ISO("trashed_at")} AS "trashedAt"`;
const GUEST_COLUMNS = `user_id AS "userId", page_id AS "pageId", workspace_id AS "workspaceId", level, title, icon, parent_id AS "parentId",
  sort_key AS "sortKey", ${ISO("trashed_at")} AS "trashedAt"`;

/**
 * The workspaces an upload may touch, sorted: those of the pages it names, and of the pages it creates, where the
 * writer is a current member. Pages elsewhere stay unloaded and so don't exist for the upload. Also returns which of
 * the named ids exist anywhere, so a new page can't take an id that is in use where its writer can't see it.
 */
export async function scopeOf(db: pg.ClientBase, actor: string, pageIds: readonly string[], created: readonly string[]): Promise<{ workspaces: string[]; taken: Set<string> }> {
  const { rows } = await db.query<{ id: string | null; workspace_id: string }>(
    `SELECT p.id, p.workspace_id FROM app.page p WHERE p.id = ANY($1)
     UNION ALL SELECT NULL, w FROM unnest($2::text[]) AS w`,
    [pageIds, created],
  );
  const taken = new Set(rows.flatMap((r) => (r.id === null ? [] : [r.id])));
  const candidates = [...new Set(rows.map((r) => r.workspace_id))];
  const member = await db.query<{ workspace_id: string }>(
    "SELECT workspace_id FROM app.workspace_member WHERE user_id = $1 AND removed_at IS NULL AND workspace_id = ANY($2)",
    [actor, candidates],
  );
  // Byte order, as every upload sorts them, so two uploads always take their locks in the same order.
  const workspaces = member.rows.map((r) => r.workspace_id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { workspaces, taken };
}

/** Takes each workspace's access lock, in the order given. Held until the transaction ends. */
export async function lockWorkspaces(db: pg.ClientBase, workspaces: readonly string[]): Promise<void> {
  for (const id of workspaces) await db.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [id]);
}

/** Every row access is decided from in these workspaces. Links arrive with their table in PR 8b. */
export async function loadWorld(db: pg.ClientBase, workspaces: readonly string[]): Promise<World> {
  if (workspaces.length === 0) return makeWorld();
  const [pages, members, shares] = await Promise.all([
    db.query<Page>(`SELECT ${PAGE_COLUMNS} FROM app.page WHERE workspace_id = ANY($1)`, [workspaces]),
    db.query<Member>(
      `SELECT workspace_id AS "workspaceId", user_id AS "userId", role, removed_at IS NOT NULL AS removed FROM app.workspace_member WHERE workspace_id = ANY($1)`,
      [workspaces],
    ),
    db.query<Share>(`SELECT s.page_id AS "pageId", s.user_id AS "userId", s.level FROM app.page_share s JOIN app.page p ON p.id = s.page_id WHERE p.workspace_id = ANY($1)`, [
      workspaces,
    ]),
  ]);
  return makeWorld({ pages: pages.rows, members: members.rows, shares: shares.rows });
}

/** How many guest rows each of these guests has, in every workspace: a guest may see at most so many pages in all. */
export async function guestTotals(db: pg.ClientBase, userIds: readonly string[]): Promise<Map<string, number>> {
  const { rows } = await db.query<{ user_id: string; n: number }>("SELECT user_id, count(*)::int AS n FROM app.guest_page WHERE user_id = ANY($1) GROUP BY user_id", [userIds]);
  return new Map(userIds.map((id) => [id, rows.find((r) => r.user_id === id)?.n ?? 0]));
}

/** The stored guest rows of these pages. */
export async function guestRowsOf(db: pg.ClientBase, pageIds: readonly string[]): Promise<GuestRow[]> {
  if (pageIds.length === 0) return [];
  return (await db.query<GuestRow>(`SELECT ${GUEST_COLUMNS} FROM app.guest_page WHERE page_id = ANY($1)`, [pageIds])).rows;
}

const samePage = (a: Page, b: Page): boolean =>
  a.workspaceId === b.workspaceId && a.scope === b.scope && a.ownerId === b.ownerId && a.createdBy === b.createdBy && a.parentId === b.parentId &&
  a.title === b.title && a.icon === b.icon && a.sortKey === b.sortKey && a.trashedAt === b.trashedAt;

const sameGuest = (a: GuestRow, b: GuestRow): boolean =>
  a.level === b.level && a.title === b.title && a.icon === b.icon && a.parentId === b.parentId && a.sortKey === b.sortKey && a.trashedAt === b.trashedAt;

export type Flush = {
  before: World;
  after: World;
  /** Pages that were deleted at some point, even if an id came back later: their old rows and bodies go. */
  deleted: ReadonlySet<string>;
  /** Pages the upload changed. */
  touched: ReadonlySet<string>;
  /** Guest rows as stored before, and as they should be now, for the pages whose rows were looked at. */
  guestBefore: ReadonlyMap<string, GuestRow>;
  guestAfter: ReadonlyMap<string, GuestRow>;
  /** Pages whose open bodies apps/sync should check again: trashed, restored, moved or deleted. */
  recheck: ReadonlySet<string>;
};

const pageJson = (p: Page) => ({
  id: p.id,
  workspace_id: p.workspaceId,
  scope: p.scope,
  owner_id: p.ownerId,
  created_by: p.createdBy,
  parent_id: p.parentId,
  title: p.title,
  icon: p.icon,
  sort_key: p.sortKey,
  trashed_at: p.trashedAt,
});

const COLUMNS = "id, workspace_id, scope, owner_id, created_by, parent_id, title, icon, sort_key, trashed_at";
const RECORD = `id text, workspace_id text, scope text, owner_id text, created_by text, parent_id text, title text, icon text, sort_key text, trashed_at timestamptz`;

/** Writes what changed, and tells apps/sync which pages to check again, in the caller's transaction. */
export async function flush(db: pg.ClientBase, f: Flush): Promise<{ statements: number }> {
  let statements = 0;
  const run = async (sql: string, values: unknown[]) => {
    statements++;
    await db.query(sql, values);
  };
  const removed = [...f.deleted].filter((id) => f.before.pages.has(id));
  const cascaded = new Set(removed);
  const inserted: Page[] = [];
  const updated: Page[] = [];
  for (const id of f.touched) {
    const now = f.after.pages.get(id);
    if (now === undefined) continue;
    const old = f.before.pages.get(id);
    if (old === undefined || f.deleted.has(id)) inserted.push(now);
    else if (!samePage(old, now)) updated.push(now);
  }
  // Children go with their parents by cascade, bodies and guest rows included.
  if (removed.length > 0) await run("DELETE FROM app.page WHERE id = ANY($1)", [removed]);
  // One statement checks its foreign keys at its end, so parents and children can arrive in any order.
  if (inserted.length > 0) {
    await run(`INSERT INTO app.page (${COLUMNS}) SELECT * FROM jsonb_to_recordset($1) AS r(${RECORD})`, [JSON.stringify(inserted.map(pageJson))]);
  }
  if (updated.length > 0) {
    await run(
      `UPDATE app.page p SET scope = r.scope, owner_id = r.owner_id, parent_id = r.parent_id, title = r.title, icon = r.icon, sort_key = r.sort_key,
         trashed_at = r.trashed_at, updated_at = now()
       FROM jsonb_to_recordset($1) AS r(${RECORD}) WHERE p.id = r.id`,
      [JSON.stringify(updated.map(pageJson))],
    );
  }

  const gone: string[] = [];
  const put: GuestRow[] = [];
  for (const [key, row] of f.guestBefore) if (!f.guestAfter.has(key) && !cascaded.has(row.pageId)) gone.push(key);
  for (const [key, row] of f.guestAfter) {
    const old = f.guestBefore.get(key);
    if (old === undefined || !sameGuest(old, row) || f.deleted.has(row.pageId)) put.push(row);
  }
  if (gone.length > 0) await run("DELETE FROM app.guest_page WHERE id = ANY($1)", [gone]);
  if (put.length > 0) {
    await run(
      `INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, icon, parent_id, sort_key, trashed_at)
       SELECT r.user_id || ':' || r.page_id, r.user_id, r.page_id, r.workspace_id, r.level, r.title, r.icon, r.parent_id, r.sort_key, r.trashed_at
       FROM jsonb_to_recordset($1) AS r(user_id text, page_id text, workspace_id text, level text, title text, icon text, parent_id text, sort_key text, trashed_at timestamptz)
       ON CONFLICT (id) DO UPDATE SET level = EXCLUDED.level, title = EXCLUDED.title, icon = EXCLUDED.icon, parent_id = EXCLUDED.parent_id,
         sort_key = EXCLUDED.sort_key, trashed_at = EXCLUDED.trashed_at`,
      [
        JSON.stringify(
          put.map((r) => ({ user_id: r.userId, page_id: r.pageId, workspace_id: r.workspaceId, level: r.level, title: r.title, icon: r.icon, parent_id: r.parentId, sort_key: r.sortKey, trashed_at: r.trashedAt })),
        ),
      ],
    );
  }
  if (f.recheck.size > 0) {
    statements++;
    await notifyAccess(db, { pages: [...f.recheck] });
  }
  return { statements };
}

