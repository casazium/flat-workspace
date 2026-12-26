import type { Page, Role } from "../workspace/api.ts";
import type { ShareLevel } from "./writes.ts";

/**
 * What the workspace reads from the device's synced rows (M2 PR 10a): its workspaces, a workspace's pages and trash,
 * and the people mentions can name. Plain SQL over the local tables in `schema.ts`, so the same queries run against
 * PowerSync's SQLite in the browser and against node:sqlite in tests.
 *
 * What a device holds is decided on the server (powersync/sync-config.yaml); these queries only choose among it. A
 * guest's pages come from `guest_page`, a member's from `page`. A member's own Private pages arrive in their own
 * bucket (`own_rows`), and nobody else's ever reach the device, so `scope = 'private'` alone picks out the reader's
 * Private section (M2 PR 10c).
 */
export type GetAll = <T>(sql: string, params?: unknown[]) => Promise<T[]>;
export type WorkspaceRow = { id: string; name: string; role: Role };
/** `pickable: false` for M1's members, whose existing mentions resolve but whom a new mention can't name. */
export type Person = { id: string; name: string; pickable?: false };
/** A page in the trash: `private` when it was in the reader's Private section, where a restore puts it back. */
/** What is inside a page, by kind. */
export type Inside = { pages: number; tables: number; rows: number };
export type TrashedPage = Page & { private: boolean; /** Everything inside it, whenever it went to the trash. */ inside: Inside };

/** The workspaces this user is in, by their own membership row, which arrives in their own bucket. */
export const WORKSPACES_SQL = `SELECT w.id AS id, w.name AS name, m.role AS role
  FROM workspace w JOIN workspace_member m ON m.workspace_id = w.id AND m.user_id = ?
  ORDER BY w.name, w.id`;

const PAGE_COLUMNS = `id, parent_id AS parentId, title, icon, sort_key AS sortKey, trashed_at AS trashedAt, kind`;
// A guest's rows carry their page's kind (M3 PR 6a), so a database shared with them opens as one; their database rows
// aren't guest rows, so none is a row.
const GUEST_COLUMNS = `page_id AS id, parent_id AS parentId, title, icon, sort_key AS sortKey, trashed_at AS trashedAt, kind`;
/** A database's rows open from the database, not the sidebar, so a 10,000-row database doesn't flood it (M3 PR 3). */
const NOT_ROW = `kind IS NOT 'row'`;

/**
 * A workspace's live pages, members' and guests' alike. The sidebar orders them; parents first keeps it simple to read.
 * A page under a trashed page is left out too: trashing on the device marks only the page itself (M2 PR 10b), and the
 * server's trash of its subpages arrives later. The same goes for a guest's own rows (11d). UNION, not UNION ALL, so a cycle in bad data still ends.
 *
 * Each step down a tree finds children through the `by_parent` index, and must be written so SQLite can use it: on
 * PowerSync's views the columns are JSON expressions, and the index (workspace, parent) serves a step only when it
 * names the workspace and starts from the tree found so far, which `CROSS JOIN` makes SQLite keep. Written plainly,
 * each step scanned the whole table: 7 seconds at 10,000 pages on Node and far more in a browser, rerun on every
 * change (M2 PR 14d). scale.test.ts checks the plans.
 */
const GONE = `WITH RECURSIVE gone(id) AS (
    SELECT id FROM page WHERE workspace_id = ?1 AND trashed_at IS NOT NULL
    UNION SELECT p.id FROM gone g CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = g.id
  ),
  guest_gone(id) AS (
    SELECT page_id FROM guest_page WHERE workspace_id = ?1 AND trashed_at IS NOT NULL
    UNION SELECT g.page_id FROM guest_gone CROSS JOIN guest_page g ON g.workspace_id = ?1 AND g.parent_id = guest_gone.id
  ),
  placed(id, scope) AS (
    SELECT id, scope FROM page WHERE workspace_id = ?1 AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM page))
    UNION SELECT p.id, placed.scope FROM placed CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = placed.id
  )`;
/**
 * A page's section is its top page's (M2 PR 11c): moving a page in or out of Private writes only that page on the
 * device, and the server's rewrite of the pages under it arrives later. On the server a tree is always one section.
 * A page in a loop of parents, with no top, keeps its own.
 */
const IN_SECTION = (section: string) =>
  `(id IN (SELECT id FROM placed WHERE scope = '${section}') OR (scope = '${section}' AND id NOT IN (SELECT id FROM placed)))`;
export const PAGES_SQL = `${GONE}
  SELECT ${PAGE_COLUMNS} FROM page WHERE workspace_id = ?1 AND ${NOT_ROW} AND ${IN_SECTION("workspace")} AND trashed_at IS NULL AND id NOT IN (SELECT id FROM gone)
  UNION ALL
  SELECT ${GUEST_COLUMNS} FROM guest_page WHERE workspace_id = ?1 AND trashed_at IS NULL
    AND page_id NOT IN (SELECT id FROM page) AND page_id NOT IN (SELECT id FROM guest_gone)
  ORDER BY sortKey, id`;

/**
 * The pages a guest may edit in a workspace (M2 PR 11d): their own rows at the edit level, which the server sets from
 * the nearest share above each page. A member's pages aren't here; members edit every workspace page.
 */
/** The pages a guest may comment on (M5 PR 1): their own rows at the comment level or above. */
export const COMMENTABLE_SQL = `SELECT page_id AS id FROM guest_page WHERE workspace_id = ?1 AND level IN ('comment', 'edit') AND page_id NOT IN (SELECT id FROM page)`;
export const EDITABLE_SQL = `SELECT page_id AS id FROM guest_page WHERE workspace_id = ?1 AND level = 'edit' AND page_id NOT IN (SELECT id FROM page)`;

/** The reader's live Private pages in a workspace (M2 PR 10c), left out under a trashed page as above. */
export const PRIVATE_SQL = `${GONE}
  SELECT ${PAGE_COLUMNS} FROM page WHERE workspace_id = ?1 AND ${NOT_ROW} AND ${IN_SECTION("private")} AND trashed_at IS NULL AND id NOT IN (SELECT id FROM gone)
  ORDER BY sortKey, id`;

/**
 * A workspace's trash, most recently trashed first, as M1's server listed it. The reader's trashed Private pages are in
 * it too, marked, since a restore puts them back in their Private section (M2 PR 10c).
 *
 * A page anywhere under a trashed one is left out (decision 0131): the server refuses to bring it back first. The page
 * itself may not be marked, or may be marked while one between them isn't: the device marks only what was trashed on
 * it. What is inside it is counted whole, by kind: all of it goes if the page is deleted for good (decision 0164).
 */
export const TRASH_SQL = `WITH RECURSIVE guest_below(id) AS (
    SELECT p.page_id FROM guest_page g CROSS JOIN guest_page p ON p.workspace_id = ?1 AND p.parent_id = g.page_id WHERE g.workspace_id = ?1 AND g.trashed_at IS NOT NULL
    UNION SELECT p.page_id FROM guest_below b CROSS JOIN guest_page p ON p.workspace_id = ?1 AND p.parent_id = b.id
  ),
  below(id) AS (
    SELECT p.id FROM page g CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = g.id WHERE g.workspace_id = ?1 AND g.trashed_at IS NOT NULL
    -- A guest's database is a guest's page, and its rows aren't (M3 PR 6a).
    UNION SELECT p.id FROM guest_page g CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = g.page_id WHERE g.workspace_id = ?1 AND g.trashed_at IS NOT NULL
    UNION SELECT p.id FROM guest_below g CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = g.id
    UNION SELECT p.id FROM below b CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = b.id
  ),
  top AS (
    SELECT ${PAGE_COLUMNS}, scope = 'private' AS private FROM page WHERE workspace_id = ?1 AND scope IN ('workspace', 'private') AND trashed_at IS NOT NULL AND id NOT IN (SELECT id FROM below)
    UNION ALL
    SELECT ${GUEST_COLUMNS}, 0 AS private FROM guest_page WHERE workspace_id = ?1 AND trashed_at IS NOT NULL
      AND page_id NOT IN (SELECT id FROM page) AND page_id NOT IN (SELECT id FROM guest_below)
  ),
  guest_held(top, id, kind) AS (
    SELECT t.id, p.page_id, p.kind FROM top t CROSS JOIN guest_page p ON p.workspace_id = ?1 AND p.parent_id = t.id
    UNION SELECT h.top, p.page_id, p.kind FROM guest_held h CROSS JOIN guest_page p ON p.workspace_id = ?1 AND p.parent_id = h.id
  ),
  held(top, id, kind) AS (
    SELECT t.id, p.id, p.kind FROM top t CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = t.id
    UNION SELECT h.top, p.id, p.kind FROM guest_held h CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = h.id
    UNION SELECT h.top, p.id, p.kind FROM held h CROSS JOIN page p ON p.workspace_id = ?1 AND p.parent_id = h.id
  ),
  inner(top, n, tables, rows) AS (
    SELECT top, count(*), sum(kind IS 'database'), sum(kind IS 'row') FROM (SELECT top, id, kind FROM held UNION SELECT top, id, kind FROM guest_held) GROUP BY top
  )
  SELECT top.*, ifnull(i.n, 0) AS inside, ifnull(i.tables, 0) AS tables, ifnull(i.rows, 0) AS rows FROM top LEFT JOIN inner i ON i.top = top.id
  ORDER BY trashedAt DESC, sortKey, id`;

/**
 * People mentions name in a workspace: its accounts this device may see, which a new mention may pick, and M1's
 * members (M2 PR 13b), which only existing mentions show. An M1 member an operator linked to an account shows that
 * account's name when the device holds its profile, and their old name otherwise. An M1 member whose id is also an
 * account's in the workspace is that account.
 */
export const PEOPLE_SQL = `SELECT p.id AS id, p.name AS name, 1 AS pickable FROM profile p
    JOIN workspace_member m ON m.user_id = p.id AND m.workspace_id = ?1
  UNION ALL
  SELECT l.id AS id, COALESCE(NULLIF(trim(a.name), ''), l.name) AS name, 0 AS pickable FROM legacy_member l
    LEFT JOIN profile a ON a.id = l.account_id
    WHERE l.workspace_id = ?1 AND l.id NOT IN (SELECT user_id FROM workspace_member WHERE workspace_id = ?1)
  ORDER BY name, id`;

/**
 * A workspace's members for the members screen (M2 PR 11a): their membership row's id, which the server keys
 * `user_id:workspace_id`, their name (empty until their profile arrives), and their role. Owners first, then admins,
 * members and guests, each by name.
 */
export type MemberRow = { id: string; userId: string; name: string; role: Role };
export const MEMBERS_SQL = `SELECT m.id AS id, m.user_id AS userId, p.name AS name, m.role AS role
  FROM workspace_member m LEFT JOIN profile p ON p.id = m.user_id
  WHERE m.workspace_id = ?1
  ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, p.name IS NULL, p.name, m.user_id`;

/**
 * Who a page is shared with (M2 PR 11b): its own shares, and those on the pages above it, which reach it too. Each
 * names the page the share is on (`fromId`, `fromTitle`), so the dialog can tell a share it can change from one it
 * can only point to. Nearest page first, then by name. UNION, not UNION ALL, so a cycle in bad data still ends.
 */
export type ShareRow = { id: string; userId: string; name: string; role: Role | null; level: ShareLevel; fromId: string; fromTitle: string; depth: number };
export const SHARES_SQL = `WITH RECURSIVE up(id, parent_id, title, depth) AS (
    SELECT id, parent_id, title, 0 FROM page WHERE id = ?1
    UNION SELECT p.id, p.parent_id, p.title, up.depth + 1 FROM page p JOIN up ON p.id = up.parent_id WHERE up.depth < 1000
  ),
  -- Parents that loop (which the server refuses, but a device can hold mid-sync) would repeat each page at every depth.
  near(id, title, depth) AS (SELECT id, title, MIN(depth) FROM up GROUP BY id)
  SELECT s.id AS id, s.user_id AS userId, pr.name AS name, m.role AS role, s.level AS level, near.id AS fromId, near.title AS fromTitle, near.depth AS depth
  FROM page_share s JOIN near ON s.page_id = near.id
  JOIN page tp ON tp.id = ?1
  LEFT JOIN profile pr ON pr.id = s.user_id
  LEFT JOIN workspace_member m ON m.user_id = s.user_id AND m.workspace_id = tp.workspace_id
  ORDER BY near.depth, pr.name IS NULL, pr.name, s.user_id`;

/**
 * A page and every page under it (M2 PR 11c), with who made each (null for M1's pages, and for ones whose maker
 * deleted their account) and how many shares each has: what moving it into Private depends on. A guest's
 * pages are their own rows (11d), with no creator or shares on the device; where to move them depends only on which
 * pages are under them.
 */
export type SubtreeRow = { id: string; createdBy: string | null; shares: number };
export const SUBTREE_SQL = `WITH RECURSIVE tree(id, parent_id, created_by) AS (
    SELECT id, parent_id, created_by FROM page
    UNION ALL SELECT page_id, parent_id, NULL FROM guest_page WHERE page_id NOT IN (SELECT id FROM page)
  ),
  down(id) AS (
    SELECT id FROM tree WHERE id = ?1
    UNION SELECT t.id FROM tree t JOIN down ON t.parent_id = down.id
  )
  SELECT t.id AS id, t.created_by AS createdBy, (SELECT COUNT(*) FROM page_share s WHERE s.page_id = t.id) AS shares
  FROM tree t JOIN down ON down.id = t.id
  ORDER BY t.id`;

/**
 * The live read-only links that reach a page (M2 PR 12c): its own and its ancestors', nearest first, then oldest
 * first, with who made each and whether they still can. A link whose maker is gone or became a guest opens nothing
 * (`packages/access`), so `role` tells the dialog to say so. A link made on this device has no `createdAt` until the
 * server sends it back.
 */
export type LinkRow = { id: string; createdBy: string; name: string; role: Role | null; createdAt: string | null; lastViewedAt: string | null; fromId: string; fromTitle: string; depth: number };
export const LINKS_SQL = `WITH RECURSIVE up(id, parent_id, title, depth) AS (
    SELECT id, parent_id, title, 0 FROM page WHERE id = ?1
    UNION SELECT p.id, p.parent_id, p.title, up.depth + 1 FROM page p JOIN up ON p.id = up.parent_id WHERE up.depth < 1000
  ),
  near(id, title, depth) AS (SELECT id, title, MIN(depth) FROM up GROUP BY id)
  SELECT l.id AS id, l.created_by AS createdBy, pr.name AS name, m.role AS role, l.created_at AS createdAt, l.last_viewed_at AS lastViewedAt,
    near.id AS fromId, near.title AS fromTitle, near.depth AS depth
  FROM page_link l JOIN near ON l.page_id = near.id
  LEFT JOIN profile pr ON pr.id = l.created_by
  LEFT JOIN workspace_member m ON m.user_id = l.created_by AND m.workspace_id = l.workspace_id
  WHERE l.revoked_at IS NULL
  ORDER BY near.depth, l.created_at IS NULL, l.created_at, l.id`;

/**
 * Every read-only link of a workspace (M2 PR 12d), live first, newest first, for its owners' and admins' list: the
 * page (its title null when the device doesn't hold it), who made it, and when it was made, revoked and last opened.
 */
export type WorkspaceLinkRow = {
  id: string;
  pageId: string;
  title: string | null;
  trashed: boolean;
  createdBy: string;
  name: string;
  role: Role | null;
  createdAt: string | null;
  revokedAt: string | null;
  lastViewedAt: string | null;
};
export const WORKSPACE_LINKS_SQL = `SELECT l.id AS id, l.page_id AS pageId, p.title AS title, p.trashed_at IS NOT NULL AS trashed, l.created_by AS createdBy,
    pr.name AS name, m.role AS role, l.created_at AS createdAt, l.revoked_at AS revokedAt, l.last_viewed_at AS lastViewedAt
  FROM page_link l
  LEFT JOIN page p ON p.id = l.page_id
  LEFT JOIN profile pr ON pr.id = l.created_by
  LEFT JOIN workspace_member m ON m.user_id = l.created_by AND m.workspace_id = l.workspace_id
  WHERE l.workspace_id = ?1
  ORDER BY l.revoked_at IS NOT NULL, l.created_at IS NOT NULL, l.created_at DESC, l.revoked_at DESC, l.id`;

/** Whether a workspace lets its pages be linked; true until the device knows otherwise, as the server starts it. */
export const LINKS_ENABLED_SQL = `SELECT links_enabled AS enabled FROM workspace WHERE id = ?`;

/**
 * A workspace's live rows, for search's titles (M1b PR 2): rows aren't among the sidebar's pages. The search dialog keeps
 * those whose database is among the pages it has, so a row of a trashed database is left out with it.
 */
export type RowTitle = { id: string; title: string; icon: string | null; parentId: string };
export const ROW_TITLES_SQL = `SELECT id, title, icon, parent_id AS parentId FROM page WHERE workspace_id = ?1 AND kind = 'row' AND trashed_at IS NULL`;

/** Pages by their ids, a JSON list: a guest's are in a table of their own. */
const TITLES_SQL = `SELECT id, title FROM page WHERE id IN (SELECT value FROM json_each(?1))
  UNION SELECT page_id AS id, title FROM guest_page WHERE page_id IN (SELECT value FROM json_each(?1))`;

/** Every page this device may hold anything of, in any workspace, trashed or not: what reconciliation keeps. */
export const PAGE_IDS_SQL = `SELECT id FROM page UNION SELECT page_id AS id FROM guest_page`;

const ROLES: readonly Role[] = ["owner", "admin", "member", "guest"];

/** The reads, over any SQL runner. Rows with a value the app doesn't know (a role, a missing name) are left out. */
export function readRows(getAll: GetAll) {
  const page = (p: Page): Page => ({
    id: p.id,
    parentId: p.parentId ?? null,
    title: p.title ?? "",
    icon: p.icon ?? null,
    sortKey: p.sortKey ?? "",
    trashedAt: p.trashedAt ?? null,
    // A kind this app doesn't know reads as a plain page.
    ...(p.kind === "database" || p.kind === "row" ? { kind: p.kind } : {}),
  });
  const pages = async (sql: string, workspaceId: string): Promise<Page[]> => (await getAll<Page>(sql, [workspaceId])).map(page);
  return {
    workspaces: async (userId: string): Promise<WorkspaceRow[]> =>
      (await getAll<WorkspaceRow>(WORKSPACES_SQL, [userId])).filter((w) => ROLES.includes(w.role)).map((w) => ({ id: w.id, name: w.name ?? "", role: w.role })),
    pages: (workspaceId: string) => pages(PAGES_SQL, workspaceId),
    privatePages: (workspaceId: string) => pages(PRIVATE_SQL, workspaceId),
    trash: async (workspaceId: string): Promise<TrashedPage[]> =>
      (await getAll<Page & { private: number | boolean | null; inside: number; tables: number; rows: number }>(TRASH_SQL, [workspaceId])).map((p) => ({
        ...page(p),
        private: p.private === 1 || p.private === true,
        inside: { pages: Number(p.inside) - Number(p.tables) - Number(p.rows), tables: Number(p.tables), rows: Number(p.rows) },
      })),
    people: async (workspaceId: string): Promise<Person[]> =>
      (await getAll<{ id: string; name: string | null; pickable: number | boolean }>(PEOPLE_SQL, [workspaceId]))
        .filter((p): p is { id: string; name: string; pickable: number | boolean } => typeof p.name === "string")
        .map((p) => (p.pickable === 1 || p.pickable === true ? { id: p.id, name: p.name } : { id: p.id, name: p.name, pickable: false })),
    members: async (workspaceId: string): Promise<MemberRow[]> =>
      (await getAll<MemberRow>(MEMBERS_SQL, [workspaceId])).filter((m) => ROLES.includes(m.role)).map((m) => ({ id: m.id, userId: m.userId, name: m.name ?? "", role: m.role })),
    shares: async (pageId: string): Promise<ShareRow[]> =>
      (await getAll<ShareRow>(SHARES_SQL, [pageId]))
        .filter((s) => s.level === "view" || s.level === "comment" || s.level === "edit")
        .map((s) => ({ ...s, name: s.name ?? "", role: ROLES.includes(s.role as Role) ? s.role : null, fromTitle: s.fromTitle ?? "" })),
    editable: async (workspaceId: string): Promise<Set<string>> => new Set((await getAll<{ id: string }>(EDITABLE_SQL, [workspaceId])).map((r) => r.id)),
    commentable: async (workspaceId: string): Promise<Set<string>> => new Set((await getAll<{ id: string }>(COMMENTABLE_SQL, [workspaceId])).map((r) => r.id)),
    subtree: async (pageId: string): Promise<SubtreeRow[]> =>
      (await getAll<SubtreeRow>(SUBTREE_SQL, [pageId])).map((r) => ({ id: r.id, createdBy: r.createdBy, shares: Number(r.shares) })),
    links: async (pageId: string): Promise<LinkRow[]> =>
      (await getAll<LinkRow>(LINKS_SQL, [pageId])).map((l) => ({ ...l, name: l.name ?? "", role: ROLES.includes(l.role as Role) ? l.role : null, fromTitle: l.fromTitle ?? "" })),
    workspaceLinks: async (workspaceId: string): Promise<WorkspaceLinkRow[]> =>
      (await getAll<Omit<WorkspaceLinkRow, "trashed"> & { trashed: number | boolean | null }>(WORKSPACE_LINKS_SQL, [workspaceId])).map((l) => ({
        ...l,
        title: l.title ?? null,
        trashed: l.trashed === 1 || l.trashed === true,
        name: l.name ?? "",
        role: ROLES.includes(l.role as Role) ? l.role : null,
      })),
    linksEnabled: async (workspaceId: string): Promise<boolean> => {
      const [row] = await getAll<{ enabled: number | boolean | null }>(LINKS_ENABLED_SQL, [workspaceId]);
      return row === undefined || row.enabled === null || row.enabled === 1 || row.enabled === true;
    },
    rowTitles: async (workspaceId: string): Promise<RowTitle[]> =>
      (await getAll<{ id: string; title: string | null; icon: string | null; parentId: string | null }>(ROW_TITLES_SQL, [workspaceId]))
        .filter((r): r is { id: string; title: string | null; icon: string | null; parentId: string } => typeof r.parentId === "string")
        .map((r) => ({ id: r.id, title: r.title ?? "", icon: r.icon ?? null, parentId: r.parentId })),
    /** The titles of these pages and rows, of those the device has, trashed ones too. */
    titles: async (ids: readonly string[]): Promise<Map<string, string>> =>
      new Map((await getAll<{ id: string; title: string | null }>(TITLES_SQL, [JSON.stringify(ids)])).map((r) => [r.id, r.title ?? ""])),
    pageIds: async (): Promise<Set<string>> => new Set((await getAll<{ id: string }>(PAGE_IDS_SQL)).map((r) => r.id)),
  };
}
export type RowReads = ReturnType<typeof readRows>;
