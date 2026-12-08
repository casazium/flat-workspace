import type { Page, Role } from "../workspace/api.ts";

/**
 * What the workspace reads from the device's synced rows (M2 PR 10a): its workspaces, a workspace's pages and trash,
 * and the people mentions can name. Plain SQL over the local tables in `schema.ts`, so the same queries run against
 * PowerSync's SQLite in the browser and against node:sqlite in tests.
 *
 * What a device holds is decided on the server (powersync/sync-config.yaml); these queries only choose among it. A
 * guest's pages come from `guest_page`, a member's from `page`. Private pages arrive with the Private section (10c),
 * so the sidebar shows workspace pages only, as M1's page list did.
 */
export type GetAll = <T>(sql: string, params?: unknown[]) => Promise<T[]>;
export type WorkspaceRow = { id: string; name: string; role: Role };
export type Person = { id: string; name: string };

/** The workspaces this user is in, by their own membership row, which arrives in their own bucket. */
export const WORKSPACES_SQL = `SELECT w.id AS id, w.name AS name, m.role AS role
  FROM workspace w JOIN workspace_member m ON m.workspace_id = w.id AND m.user_id = ?
  ORDER BY w.name, w.id`;

const PAGE_COLUMNS = `id, parent_id AS parentId, title, icon, sort_key AS sortKey, trashed_at AS trashedAt`;
const GUEST_COLUMNS = `page_id AS id, parent_id AS parentId, title, icon, sort_key AS sortKey, trashed_at AS trashedAt`;

/**
 * A workspace's live pages, members' and guests' alike. The sidebar orders them; parents first keeps it simple to read.
 * A page under a trashed page is left out too: trashing on the device marks only the page itself (M2 PR 10b), and the
 * server's trash of its subpages arrives later. UNION, not UNION ALL, so a cycle in bad data still ends.
 */
export const PAGES_SQL = `WITH RECURSIVE gone(id) AS (
    SELECT id FROM page WHERE workspace_id = ?1 AND trashed_at IS NOT NULL
    UNION SELECT p.id FROM page p JOIN gone g ON p.parent_id = g.id
  )
  SELECT ${PAGE_COLUMNS} FROM page WHERE workspace_id = ?1 AND scope = 'workspace' AND trashed_at IS NULL AND id NOT IN (SELECT id FROM gone)
  UNION ALL
  SELECT ${GUEST_COLUMNS} FROM guest_page WHERE workspace_id = ?1 AND trashed_at IS NULL
    AND page_id NOT IN (SELECT id FROM page)
  ORDER BY sortKey, id`;

/** A workspace's trash, most recently trashed first, as M1's server listed it. */
export const TRASH_SQL = `SELECT ${PAGE_COLUMNS} FROM page WHERE workspace_id = ?1 AND scope = 'workspace' AND trashed_at IS NOT NULL
  UNION ALL
  SELECT ${GUEST_COLUMNS} FROM guest_page WHERE workspace_id = ?1 AND trashed_at IS NOT NULL
    AND page_id NOT IN (SELECT id FROM page)
  ORDER BY trashedAt DESC, sortKey, id`;

/** People a mention can name in a workspace: its accounts this device may see, and M1's members (until PR 13). */
export const PEOPLE_SQL = `SELECT p.id AS id, p.name AS name FROM profile p
    JOIN workspace_member m ON m.user_id = p.id AND m.workspace_id = ?1
  UNION
  SELECT id, name FROM legacy_member WHERE workspace_id = ?1
  ORDER BY name, id`;

/** Every page this device may hold anything of, in any workspace, trashed or not: what reconciliation keeps. */
export const PAGE_IDS_SQL = `SELECT id FROM page UNION SELECT page_id AS id FROM guest_page`;

const ROLES: readonly Role[] = ["owner", "admin", "member", "guest"];

/** The reads, over any SQL runner. Rows with a value the app doesn't know (a role, a missing name) are left out. */
export function readRows(getAll: GetAll) {
  const pages = async (sql: string, workspaceId: string): Promise<Page[]> =>
    (await getAll<Page>(sql, [workspaceId])).map((p) => ({ id: p.id, parentId: p.parentId ?? null, title: p.title ?? "", icon: p.icon ?? null, sortKey: p.sortKey ?? "", trashedAt: p.trashedAt ?? null }));
  return {
    workspaces: async (userId: string): Promise<WorkspaceRow[]> =>
      (await getAll<WorkspaceRow>(WORKSPACES_SQL, [userId])).filter((w) => ROLES.includes(w.role)).map((w) => ({ id: w.id, name: w.name ?? "", role: w.role })),
    pages: (workspaceId: string) => pages(PAGES_SQL, workspaceId),
    trash: (workspaceId: string) => pages(TRASH_SQL, workspaceId),
    people: async (workspaceId: string): Promise<Person[]> =>
      (await getAll<Person>(PEOPLE_SQL, [workspaceId])).filter((p) => typeof p.name === "string").map((p) => ({ id: p.id, name: p.name })),
    pageIds: async (): Promise<Set<string>> => new Set((await getAll<{ id: string }>(PAGE_IDS_SQL)).map((r) => r.id)),
  };
}
export type RowReads = ReturnType<typeof readRows>;
