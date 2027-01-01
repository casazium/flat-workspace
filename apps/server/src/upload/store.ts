import { guestRowId, makeWorld, MAX_RELATIONS_PER_GUEST, PageMap, type GuestRow, type Link, type Member, type Page, type Share, type World } from "@workspace/access";
import { notifyAccess } from "@workspace/db";
import type pg from "pg";
import type { CommentTable, DatabaseTable } from "./parse.ts";

/**
 * The upload's reads and writes (M2 PR 8a). Under the workspaces' access locks, `loadPart` reads what an upload is
 * decided from (decisions 0187 and 0190), or `loadWorld` everything in those workspaces; `apply.ts` runs every operation
 * against it in memory with `packages/access`; and `flush` writes the difference back in a fixed number of statements.
 * So an upload's query count doesn't grow with its operations (the plan's "round trips, not savepoints, are the cost"),
 * only with how many levels of pages are under those it changes.
 */

/** Timestamps as ISO text with microseconds, so a trash stamp read back compares equal to itself. */
const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const PAGE_COLUMNS = `id, workspace_id AS "workspaceId", scope, owner_id AS "ownerId", created_by AS "createdBy", parent_id AS "parentId",
  title, icon, sort_key AS "sortKey", ${ISO("trashed_at")} AS "trashedAt", kind`;
const GUEST_COLUMNS = `user_id AS "userId", page_id AS "pageId", workspace_id AS "workspaceId", level, title, icon, parent_id AS "parentId",
  sort_key AS "sortKey", ${ISO("trashed_at")} AS "trashedAt"`;

/**
 * The workspaces an upload may touch, sorted: those of the pages and links it names, and of the pages it creates or
 * the memberships and workspaces it changes, where the writer is a current member. Pages elsewhere stay unloaded and
 * so don't exist for the upload. Also returns which of the named page ids exist anywhere, so a new page can't take an
 * id that is in use where its writer can't see it.
 */
export async function scopeOf(
  db: pg.ClientBase,
  actor: string,
  pageIds: readonly string[],
  workspaceIds: readonly string[],
  linkIds: readonly string[] = [],
  databaseRows: ReadonlyArray<readonly [DatabaseTable | CommentTable, string]> = [],
): Promise<{ workspaces: string[]; taken: Set<string> }> {
  // Rows of a database's tables or of comments, by table: the names are the parser's, never the client's.
  const byTable = new Map<DatabaseTable | CommentTable, string[]>();
  for (const [table, id] of databaseRows) byTable.set(table, [...(byTable.get(table) ?? []), id]);
  const tables = [...byTable.keys()].sort();
  const more = tables.map((t, i) => ` UNION ALL SELECT NULL, workspace_id FROM app.${t} WHERE id = ANY($${i + 4})`).join("");
  const { rows } = await db.query<{ id: string | null; workspace_id: string }>(
    `SELECT p.id, p.workspace_id FROM app.page p WHERE p.id = ANY($1)
     UNION ALL SELECT NULL, w FROM unnest($2::text[]) AS w
     UNION ALL SELECT NULL, l.workspace_id FROM app.page_link l WHERE l.id = ANY($3)${more}`,
    [pageIds, workspaceIds, linkIds, ...tables.map((t) => byTable.get(t))],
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

/** Plain pages carry no kind in `packages/access`, as before M3. */
const withKind = ({ kind, ...page }: Page): Page => (kind === undefined || kind === "page" ? page : { ...page, kind });

/** Every row access is decided from in these workspaces. */
export async function loadWorld(db: pg.ClientBase, workspaces: readonly string[]): Promise<World> {
  if (workspaces.length === 0) return makeWorld();
  const [pages, rest] = await Promise.all([db.query<Page>(`SELECT ${PAGE_COLUMNS} FROM app.page WHERE workspace_id = ANY($1)`, [workspaces]), peopleOf(db, workspaces)]);
  return makeWorld({ pages: pages.rows.map(withKind), ...rest });
}

/** What access is decided from beside the pages: few rows, however many pages there are. */
async function peopleOf(db: pg.ClientBase, workspaces: readonly string[]) {
  const [members, shares, links] = await Promise.all([
    // With the workspace's switch for links: whoever uploads is a member, so each workspace has a row here.
    db.query<Member & { linksEnabled: boolean }>(
      `SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId", m.role, m.removed_at IS NOT NULL AS removed, w.links_enabled AS "linksEnabled"
       FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id WHERE m.workspace_id = ANY($1)`,
      [workspaces],
    ),
    db.query<Share>(`SELECT page_id AS "pageId", user_id AS "userId", level FROM app.page_share WHERE workspace_id = ANY($1)`, [workspaces]),
    db.query<Link>(
      `SELECT id, page_id AS "pageId", workspace_id AS "workspaceId", created_by AS "createdBy", revoked_at IS NOT NULL AS revoked FROM app.page_link WHERE workspace_id = ANY($1)`,
      [workspaces],
    ),
  ]);
  return {
    members: members.rows.map(({ linksEnabled: _, ...m }): Member => m),
    shares: shares.rows,
    links: links.rows,
    linksOff: [...new Set(members.rows.flatMap((m) => (m.linksEnabled ? [] : [m.workspaceId])))],
  };
}

/** Where a stored row names the pages an operation on it is decided from. The names are written here, never the client's. */
const PAGES_NAMED_BY = {
  page_link: ["page_id"],
  database_view: ["database_id"],
  relation_edge: ["from_row", "to_row"],
  comment_thread: ["page_id"],
  comment: ["page_id"],
  database_property: ["database_id"],
  formula_definition: ["database_id"],
} as const;
export type NamesPages = keyof typeof PAGES_NAMED_BY;

/** What an upload needs of a workspace's pages, when it needs only some (part.ts). */
export type Part = {
  /** Page ids, of pages that may not exist. */
  readonly pages: readonly string[];
  /** Stored rows that name pages, by table. */
  readonly rows: ReadonlyMap<NamesPages, readonly string[]>;
  /** Databases that get new rows, whose rows are counted. */
  readonly databases: readonly string[];
  /** Pages, among those named, to read with everything under them (decision 0190). */
  readonly under: readonly string[];
  /** Whether one of those changes section: the databases that relations join to one under them are read too. */
  readonly sections: boolean;
};

/** Each level of pages under one is a query. Deeper than this, the save starts again and reads the workspace in one. */
export const MAX_LEVELS = 200;

/**
 * Every page under these, and which pages' own were read, a level at a time: asked in one recursive query, Postgres
 * plans for as many pages under each as the largest table holds, and reads the whole workspace. Rows are asked too:
 * pages can be put inside one.
 */
async function pagesUnder(db: pg.ClientBase, workspaces: readonly string[], ids: readonly string[]): Promise<{ pages: Page[]; read: string[] }> {
  const found: Page[] = [];
  const read: string[] = [];
  const seen = new Set<string>();
  for (let level = ids, n = 0; level.length > 0 && n < MAX_LEVELS; n++) {
    for (const id of level) read.push(id);
    const { rows } = await db.query<Page>(`SELECT ${PAGE_COLUMNS} FROM app.page WHERE parent_id = ANY($1) AND workspace_id = ANY($2)`, [level, workspaces]);
    const pages = rows.map(withKind).filter((p) => !seen.has(p.id));
    for (const p of pages) seen.add(p.id);
    for (const p of pages) found.push(p);
    level = pages.map((p) => p.id);
  }
  return { pages: found, read };
}

/** The databases a relation joins to one of these, from either side. Deleted relations count: their links are kept (databases.ts). */
async function relatedTo(db: pg.ClientBase, workspaces: readonly string[], ids: readonly string[]): Promise<string[]> {
  const { rows } = await db.query<{ id: string; target: string }>(
    `SELECT database_id AS id, property->>'targetDatabaseId' AS target FROM app.database_property
      WHERE workspace_id = ANY($1) AND property->>'type' = 'relation' AND (database_id = ANY($2) OR property->>'targetDatabaseId' = ANY($2))`,
    [workspaces, ids],
  );
  return [...new Set(rows.flatMap((r) => [r.id, r.target]))];
}

/**
 * What access is decided from for these pages (decision 0187): the pages named, those named by stored rows, and every
 * page above one of them; for a change that reaches further, every page under one too, and the databases related to
 * those (decision 0190); with the people, shares and links of the whole workspace. The world says NotRead when it is
 * asked for more. `rows`: how many rows each database holds, for the cap on them.
 */
export async function loadPart(db: pg.ClientBase, workspaces: readonly string[], part: Part): Promise<{ world: World; rows: Map<string, number> }> {
  const tables = [...part.rows.keys()].sort();
  const stored = tables.flatMap((t, i) => PAGES_NAMED_BY[t].map((column) => ` UNION SELECT ${column} FROM app.${t} WHERE id = ANY($${i + 3})`)).join("");
  const { pages: below, read } = await pagesUnder(db, workspaces, part.under);
  const related = part.sections ? await relatedTo(db, workspaces, [...part.under, ...below.filter((p) => p.kind === "database").map((p) => p.id)]) : [];
  const [pages, rows, rest] = await Promise.all([
    // Every id looked for comes back, with its page or without: one without doesn't exist in these workspaces.
    db.query<Page & { asked: string }>(
      `WITH RECURSIVE named(id) AS (SELECT unnest($2::text[])${stored}), up(id, parent) AS (
         SELECT p.id, p.parent_id FROM named n JOIN app.page p ON p.id = n.id WHERE p.workspace_id = ANY($1)
         UNION SELECT p.id, p.parent_id FROM up JOIN app.page p ON p.id = up.parent WHERE p.workspace_id = ANY($1)
       )
       SELECT a.asked, p.* FROM (SELECT id AS asked FROM named UNION SELECT id FROM up) a
       LEFT JOIN LATERAL (SELECT ${PAGE_COLUMNS} FROM app.page WHERE app.page.id = a.asked AND workspace_id = ANY($1)) p ON true`,
      [workspaces, [...part.pages, ...related], ...tables.map((t) => part.rows.get(t))],
    ),
    part.databases.length === 0
      ? { rows: [] }
      : db.query<{ id: string; n: number }>("SELECT parent_id AS id, count(*)::int AS n FROM app.page WHERE parent_id = ANY($1) AND workspace_id = ANY($2) GROUP BY parent_id", [part.databases, workspaces]),
    peopleOf(db, workspaces),
  ]);
  const found = [...below, ...pages.rows.flatMap(({ asked: _, ...page }) => (page.id === null ? [] : [withKind(page)]))];
  const counts = new Map(part.databases.map((id) => [id, 0]));
  for (const r of rows.rows) counts.set(r.id, r.n);
  return { world: { ...makeWorld(rest), pages: PageMap.partial(found, [...below.map((p) => p.id), ...pages.rows.map((r) => r.asked)], read) }, rows: counts };
}

/** Which of these link ids and token hashes are stored already, in any workspace. */
export async function linksTaken(db: pg.ClientBase, ids: readonly string[], hashes: readonly string[]): Promise<{ ids: Set<string>; hashes: Set<string> }> {
  const { rows } = await db.query<{ id: string | null; token_hash: string | null }>(
    `SELECT id, NULL AS token_hash FROM app.page_link WHERE id = ANY($1)
     UNION ALL SELECT NULL, token_hash FROM app.page_link_token WHERE token_hash = ANY($2)`,
    [ids, hashes],
  );
  return { ids: new Set(rows.flatMap((r) => (r.id === null ? [] : [r.id]))), hashes: new Set(rows.flatMap((r) => (r.token_hash === null ? [] : [r.token_hash]))) };
}

/** The key under which `guestTotals` counts a guest's databases, beside their pages under their own id. */
export const databasesKey = (userId: string): string => `databases\u0000${userId}`;

/**
 * How many guest rows each of these guests has, in every workspace, under their id, and how many of those are
 * databases, under `databasesKey`: a guest may see at most so many pages, and so many databases, in all.
 */
export async function guestTotals(db: pg.ClientBase, userIds: readonly string[]): Promise<Map<string, number>> {
  const { rows } = await db.query<{ user_id: string; n: number; databases: number }>(
    "SELECT user_id, count(*)::int AS n, count(*) FILTER (WHERE kind = 'database')::int AS databases FROM app.guest_page WHERE user_id = ANY($1) GROUP BY user_id",
    [userIds],
  );
  return new Map(
    userIds.flatMap((id) => {
      const r = rows.find((x) => x.user_id === id);
      return [
        [id, r?.n ?? 0],
        [databasesKey(id), r?.databases ?? 0],
      ];
    }),
  );
}

/** guestUpdate's database count, from totals keyed as `guestTotals` keys them. */
export const databaseTotals = (totals: ReadonlyMap<string, number>, isDatabase: (pageId: string) => boolean) => ({
  isDatabase,
  totals: { get: (userId: string) => totals.get(databasesKey(userId)) },
});

/**
 * Why these guests may not get the databases a change gives them, or null: one would have more than
 * MAX_RELATIONS_PER_GUEST relation properties between the databases they read, and more than before the change. `stored`
 * holds the guest rows in Postgres of the pages looked at, `was` and `now` the same pages' before and after the change.
 */
export async function relationsRefusal(db: pg.ClientBase, userIds: readonly string[], stored: ReadonlyMap<string, GuestRow>, was: ReadonlyMap<string, GuestRow>, now: ReadonlyMap<string, GuestRow>): Promise<string | null> {
  if (userIds.length === 0) return null;
  const users = new Set(userIds);
  const counts = async (rows: ReadonlyMap<string, GuestRow>): Promise<Map<string, number>> => {
    const added = [...rows].flatMap(([key, r]) => (users.has(r.userId) && !stored.has(key) ? [r] : []));
    const gone = [...stored].flatMap(([key, r]) => (users.has(r.userId) && !rows.has(key) ? [key] : []));
    const { rows: over } = await db.query<{ user_id: string; n: number }>(
      `WITH reads AS (
         SELECT user_id, page_id FROM app.guest_page WHERE user_id = ANY($1) AND kind = 'database' AND id <> ALL($2)
         UNION SELECT * FROM unnest($3::text[], $4::text[])
       )
       SELECT r.user_id, count(*)::int AS n FROM reads r
         JOIN app.database_property p ON p.database_id = r.page_id AND p.property->>'type' = 'relation'
         JOIN reads t ON t.user_id = r.user_id AND t.page_id = p.property->>'targetDatabaseId'
        GROUP BY r.user_id HAVING count(*) > $5 ORDER BY r.user_id`,
      [userIds, gone, added.map((r) => r.userId), added.map((r) => r.pageId), MAX_RELATIONS_PER_GUEST],
    );
    return new Map(over.map((r) => [r.user_id, r.n]));
  };
  const after = await counts(now);
  if (after.size === 0) return null;
  const before = await counts(was);
  for (const [userId, n] of after) if (n > (before.get(userId) ?? 0)) return tooManyRelations(n);
  return null;
}
export const tooManyRelations = (n: number): string => `a guest would see ${n} relations between databases, deleted ones included; at most ${MAX_RELATIONS_PER_GUEST}`;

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
  /** The token hashes of the links the upload made, by link id. */
  tokens?: ReadonlyMap<string, string>;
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
  kind: p.kind ?? "page",
});

const COLUMNS = "id, workspace_id, scope, owner_id, created_by, parent_id, title, icon, sort_key, trashed_at, kind";
const RECORD = `id text, workspace_id text, scope text, owner_id text, created_by text, parent_id text, title text, icon text, sort_key text, trashed_at timestamptz, kind text`;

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

  // Memberships: role changes and removals. Nobody joins through an upload, so there is nothing to insert.
  const users = new Set<string>();
  const memberKey = (m: Member) => `${m.userId}:${m.workspaceId}`;
  const oldMembers = new Map(f.before.members.map((m) => [memberKey(m), m]));
  const members = f.after.members.filter((m) => {
    const old = oldMembers.get(memberKey(m));
    return old !== undefined && (old.role !== m.role || old.removed !== m.removed);
  });
  for (const m of members) users.add(m.userId);
  if (members.length > 0) {
    await run(
      `UPDATE app.workspace_member m SET role = r.role, removed_at = CASE WHEN r.removed THEN COALESCE(m.removed_at, now()) END,
         removed_reason = CASE WHEN r.removed THEN m.removed_reason END
       FROM jsonb_to_recordset($1) AS r(user_id text, workspace_id text, role text, removed boolean)
       WHERE m.user_id = r.user_id AND m.workspace_id = r.workspace_id`,
      [JSON.stringify(members.map((m) => ({ user_id: m.userId, workspace_id: m.workspaceId, role: m.role, removed: m.removed })))],
    );
  }

  // Shares. Those of deleted pages went with them by cascade.
  const shareKey = (s: Share) => `${s.userId}:${s.pageId}`;
  const oldShares = new Map(f.before.shares.map((s) => [shareKey(s), s]));
  const newShares = new Map(f.after.shares.map((s) => [shareKey(s), s]));
  const unshared = [...oldShares.values()].filter((s) => !newShares.has(shareKey(s)) && !cascaded.has(s.pageId));
  const shared = [...newShares.values()].filter((s) => oldShares.get(shareKey(s))?.level !== s.level || f.deleted.has(s.pageId));
  for (const s of [...unshared, ...shared]) users.add(s.userId);
  if (unshared.length > 0) await run("DELETE FROM app.page_share WHERE id = ANY($1)", [unshared.map(shareKey)]);
  if (shared.length > 0) {
    await run(
      `INSERT INTO app.page_share (page_id, user_id, level) SELECT r.page_id, r.user_id, r.level FROM jsonb_to_recordset($1) AS r(page_id text, user_id text, level text)
       ON CONFLICT (page_id, user_id) DO UPDATE SET level = EXCLUDED.level`,
      [JSON.stringify(shared.map((s) => ({ page_id: s.pageId, user_id: s.userId, level: s.level })))],
    );
  }

  // Links: made, revoked (one by one or by a removal), handed to the owner or admin who kept them, or dropped with a
  // page moved into Private. Links of deleted pages went with them by cascade. A link's page is checked again by
  // apps/sync whenever the link changes, which closes its open viewers.
  const linkPages = new Set<string>();
  const made = [...f.after.links.values()].filter((l) => !f.before.links.has(l.id));
  const changed = [...f.after.links.values()].filter((l) => {
    const old = f.before.links.get(l.id);
    return old !== undefined && (old.revoked !== l.revoked || old.createdBy !== l.createdBy);
  });
  const dropped = [...f.before.links.values()].filter((l) => !f.after.links.has(l.id) && !cascaded.has(l.pageId));
  for (const l of [...changed, ...dropped]) linkPages.add(l.pageId);
  if (made.length > 0) {
    await run(
      // The link and its token's hash, which lives in a table that is never synced (migration 0008), in one statement.
      `WITH r AS (SELECT * FROM jsonb_to_recordset($1) AS r(id text, page_id text, workspace_id text, token_hash text, created_by text, revoked boolean)),
       made AS (
         INSERT INTO app.page_link (id, page_id, workspace_id, created_by, revoked_at)
         SELECT r.id, r.page_id, r.workspace_id, r.created_by, CASE WHEN r.revoked THEN now() END FROM r RETURNING id
       )
       INSERT INTO app.page_link_token (link_id, token_hash) SELECT r.id, r.token_hash FROM r JOIN made ON made.id = r.id`,
      [JSON.stringify(made.map((l) => ({ id: l.id, page_id: l.pageId, workspace_id: l.workspaceId, token_hash: f.tokens?.get(l.id), created_by: l.createdBy, revoked: l.revoked })))],
    );
  }
  if (changed.length > 0) {
    await run(
      `UPDATE app.page_link l SET created_by = r.created_by, revoked_at = CASE WHEN r.revoked THEN COALESCE(l.revoked_at, now()) END
       FROM jsonb_to_recordset($1) AS r(id text, created_by text, revoked boolean) WHERE l.id = r.id`,
      [JSON.stringify(changed.map((l) => ({ id: l.id, created_by: l.createdBy, revoked: l.revoked })))],
    );
  }
  if (dropped.length > 0) await run("DELETE FROM app.page_link WHERE id = ANY($1)", [dropped.map((l) => l.id)]);

  // The workspace's switch for links. Turning it off closes every link viewer in the workspace.
  const switched = [...new Set([...f.before.linksOff, ...f.after.linksOff])].filter((id) => f.before.linksOff.has(id) !== f.after.linksOff.has(id));
  if (switched.length > 0) {
    await run(
      "UPDATE app.workspace w SET links_enabled = NOT (w.id = ANY($2)) WHERE w.id = ANY($1)",
      [switched, switched.filter((id) => f.after.linksOff.has(id))],
    );
  }

  const names = [...f.after.renamed].filter(([id, name]) => f.before.renamed.get(id) !== name);
  if (names.length > 0) {
    await run("UPDATE app.workspace w SET name = r.name FROM jsonb_to_recordset($1) AS r(id text, name text) WHERE w.id = r.id", [
      JSON.stringify(names.map(([id, name]) => ({ id, name }))),
    ]);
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
  if (f.recheck.size > 0 || linkPages.size > 0) {
    statements++;
    await notifyAccess(db, { pages: [...new Set([...f.recheck, ...linkPages])] });
  }
  for (const id of switched.filter((id) => f.after.linksOff.has(id))) {
    statements++;
    await notifyAccess(db, { workspace: id });
  }
  // People whose role, membership or shares changed: apps/sync checks their open pages again.
  if (users.size > 0) {
    statements++;
    await notifyAccess(db, { users: [...users] });
  }
  return { statements };
}

