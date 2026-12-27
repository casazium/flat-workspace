import { keyAfter } from "@workspace/schema/order";
import { linkTokenHash, newLinkToken } from "../links/token.ts";

/**
 * Page writes on the device (M2 PR 10b; docs/design/m2-sync.md, "Writes"). Each change is written to the local `page`
 * table with `_metadata` set to `{ opId, createdAt }`, and PowerSync queues it for `POST /api/sync/upload` (upload.ts).
 * The server checks and applies it, then sends the page back; until then the device shows its own change.
 *
 * The server decides who created a page and when it was trashed, so a trash stamp is only a marker, and a new page's
 * `created_by` is the device's own note, not sent (upload.ts): without it a page that has uploaded, but not come back,
 * would look like someone else's (decision 0134). A PUT carries only the columns that aren't null, so an empty parent
 * isn't sent.
 */
export type WriteTx = {
  execute: (sql: string, params?: unknown[]) => Promise<unknown>;
  getAll: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
};
export type WriteDb = { writeTransaction: <T>(work: (tx: WriteTx) => Promise<T>) => Promise<T> };

export type WriteOptions = {
  /** The client's clock, in ms: when each change was made. */
  now?: () => number;
  /** A new random id with this prefix: `p` for pages, `o` for operations. */
  newId?: (prefix: string) => string;
};
/** For writes that make pages: whose they are. */
export type MakerOptions = WriteOptions & { userId: string };

/** A random id, `prefix_` and 16 base64url characters, the shape apps/server's own ids have. */
export function randomId(prefix: string, random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const bytes = random(new Uint8Array(12));
  const text = btoa(String.fromCharCode(...bytes));
  return `${prefix}_${text.replaceAll("+", "-").replaceAll("/", "_")}`;
}

/** `keepLinks`: on a removal or a change to guest, the person's links an owner or admin keeps (M2 PR 12d). */
export const metadata = (opId: string, createdAt: number, keepLinks: readonly string[] = []): string =>
  JSON.stringify(keepLinks.length === 0 ? { opId, createdAt } : { opId, createdAt, keepLinks: [...new Set(keepLinks)] });

/** Where a page lives: the workspace, or its creator's Private section (M2 PR 10c). */
export type Section = "workspace" | "private";

export type PageWrites = {
  /**
   * A new, untitled page, last among its siblings. Returns its id. A subpage is in its parent's section, as the server
   * requires; `section` places a top-level page, and a subpage whose parent the device doesn't hold.
   */
  create: (workspaceId: string, parentId: string | null, section?: Section) => Promise<string>;
  rename: (id: string, title: string) => Promise<void>;
  trash: (id: string) => Promise<void>;
  /**
   * Resolves to when it had gone, as the device held it at that moment: what went then comes back with it. A screen may
   * not have been drawn since the server's time replaced the device's. Null if it wasn't in the trash, or isn't here.
   */
  restore: (id: string) => Promise<string | null>;
  /**
   * Moves a page, with everything under it, last among the pages of `parentId` (M2 PR 11c). Under a parent it goes
   * to that parent's section; at the top, to `section`. Moving it to where it already is changes nothing. Into
   * Private, every share in it is stopped first, in the same transaction, since the server moves only an unshared
   * page there. Whether it may move is the server's to say.
   */
  move: (id: string, parentId: string | null, section?: Section) => Promise<void>;
};

/**
 * A page and every page under it, in a workspace (for a guest, among their own rows). Written as queries.ts's GONE
 * explains, so each step down uses the `by_parent` index on PowerSync's views (M2 PR 14d).
 */
export const BELOW_SQL = "WITH RECURSIVE down(id) AS (SELECT ?1 UNION SELECT p.id FROM down CROSS JOIN page p ON p.workspace_id = ?2 AND p.parent_id = down.id) SELECT id FROM down";
export const GUEST_BELOW_SQL = "WITH RECURSIVE down(id) AS (SELECT ?1 UNION SELECT g.page_id FROM down CROSS JOIN guest_page g ON g.workspace_id = ?2 AND g.parent_id = down.id) SELECT id FROM down";

/**
 * The section a page is in on the device: its top page's (see queries.ts). A page whose parents loop keeps its own:
 * a top page is at a depth of 0 or more, and a page in a loop counts as minus its depth, so the page itself wins.
 * Undefined when the device doesn't hold it.
 */
export async function sectionOf(tx: WriteTx, id: string): Promise<Section | undefined> {
  const [top] = await tx.getAll<{ scope: string }>(
    `WITH RECURSIVE up(id, parent_id, scope, depth) AS (
      SELECT id, parent_id, scope, 0 FROM page WHERE id = ?
      UNION SELECT p.id, p.parent_id, p.scope, up.depth + 1 FROM page p JOIN up ON p.id = up.parent_id WHERE up.depth < 1000
    )
    SELECT scope, (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM page)) AS top FROM up
    ORDER BY CASE WHEN top THEN depth ELSE -depth END DESC LIMIT 1`,
    [id],
  );
  return top === undefined ? undefined : top.scope === "private" ? "private" : "workspace";
}

/** The sort key after a parent's last page, trashed ones included: a restored page doesn't share a key. */
export async function lastKey(tx: WriteTx, table: "page" | "guest_page", workspaceId: string, parentId: string | null): Promise<string> {
  const [last] = await tx.getAll<{ key: string }>(`SELECT sort_key AS key FROM ${table} WHERE workspace_id = ? AND parent_id IS ? ORDER BY sort_key DESC LIMIT 1`, [workspaceId, parentId]);
  return keyAfter(last?.key ?? null);
}

/**
 * Where the device holds a page (M2 PR 11d): a member's `page` row, or a guest's own `guest_page` row, `user:page`,
 * which stands for the page in a guest's writes; a device holds one person's rows, so one at most. A guest's device holds no `page` rows, and PowerSync queues nothing for
 * a row the device doesn't hold, so a guest writes to their own row and the server makes it the same write to the
 * page, with the same checks. Undefined when the device holds neither.
 */
type Held = { table: "page"; rowId: string; workspaceId: string; parentId: string | null } | { table: "guest_page"; rowId: string; workspaceId: string; parentId: string | null; userId: string };
async function held(tx: WriteTx, id: string): Promise<Held | undefined> {
  const [page] = await tx.getAll<{ workspaceId: string; parentId: string | null }>("SELECT workspace_id AS workspaceId, parent_id AS parentId FROM page WHERE id = ?", [id]);
  if (page !== undefined) return { table: "page", rowId: id, ...page };
  const [guest] = await tx.getAll<{ rowId: string; userId: string; workspaceId: string; parentId: string | null }>(
    "SELECT id AS rowId, user_id AS userId, workspace_id AS workspaceId, parent_id AS parentId FROM guest_page WHERE page_id = ? LIMIT 1",
    [id],
  );
  return guest === undefined ? undefined : { table: "guest_page", ...guest };
}

export function pageWrites(db: WriteDb, { userId, now = Date.now, newId = randomId }: MakerOptions): PageWrites {
  const stamp = () => metadata(newId("o"), now());
  // A change to a page the device doesn't hold updates nothing, so nothing is queued.
  const update = (id: string, set: string, values: unknown[]) =>
    db.writeTransaction(async (tx) => {
      const at = await held(tx, id);
      if (at !== undefined) await tx.execute(`UPDATE ${at.table} SET ${set}, _metadata = ? WHERE id = ?`, [...values, stamp(), at.rowId]);
    });
  return {
    create: (workspaceId, parentId, section = "workspace") =>
      db.writeTransaction(async (tx) => {
        const parent = parentId === null ? undefined : await held(tx, parentId);
        const id = newId("p");
        if (parent?.table === "guest_page") {
          // A guest's new page goes under the id its guest row will have on the server, so that row replaces this one in
          // place. The server takes the level and the person from the session; the page is in the workspace.
          await tx.execute("INSERT INTO guest_page (id, user_id, page_id, workspace_id, level, parent_id, title, sort_key, _metadata) VALUES (?, ?, ?, ?, 'edit', ?, '', ?, ?)", [
            `${parent.userId}:${id}`,
            parent.userId,
            id,
            workspaceId,
            parentId,
            await lastKey(tx, "guest_page", workspaceId, parentId),
            stamp(),
          ]);
          return id;
        }
        // Trashed siblings keep their keys, as on the server, so a restored page doesn't share one. Top-level pages of
        // both sections share one order, so a page moved between them later keeps a key no other page has.
        const scope: Section = (parentId === null ? undefined : await sectionOf(tx, parentId)) ?? section;
        await tx.execute("INSERT INTO page (id, workspace_id, parent_id, scope, title, sort_key, created_by, _metadata) VALUES (?, ?, ?, ?, '', ?, ?, ?)", [
          id,
          workspaceId,
          parentId,
          scope,
          await lastKey(tx, "page", workspaceId, parentId),
          userId,
          stamp(),
        ]);
        return id;
      }),
    move: (id, parentId, section = "workspace") =>
      db.writeTransaction(async (tx) => {
        const page = await held(tx, id);
        if (page === undefined) return;
        if (page.table === "guest_page") {
          // A guest's pages are all in the workspace; whether they may put it there is the server's to say.
          if (parentId === page.parentId) return;
          const below = (
            await tx.getAll<{ id: string }>(GUEST_BELOW_SQL, [id, page.workspaceId])
          ).map((r) => r.id);
          if (parentId !== null && below.includes(parentId)) throw new Error("A page can't move inside itself.");
          const key = await lastKey(tx, "guest_page", page.workspaceId, parentId);
          await tx.execute("UPDATE guest_page SET parent_id = ?, sort_key = ?, _metadata = ? WHERE id = ?", [parentId, key, stamp(), page.rowId]);
          return;
        }
        const from = await sectionOf(tx, id);
        const to = (parentId === null ? undefined : await sectionOf(tx, parentId)) ?? section;
        if (parentId === page.parentId && to === from) return;
        const below = (await tx.getAll<{ id: string }>(BELOW_SQL, [id, page.workspaceId])).map((r) => r.id);
        if (parentId !== null && below.includes(parentId)) throw new Error("A page can't move inside itself.");
        if (to === "private" && from !== "private") {
          const shares = await tx.getAll<{ id: string }>(`SELECT id FROM page_share WHERE page_id IN (${below.map(() => "?").join(", ")}) ORDER BY id`, below);
          for (const share of shares) await tx.execute("UPDATE page_share SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), share.id]);
        }
        const key = await lastKey(tx, "page", page.workspaceId, parentId);
        // PowerSync sends only the columns whose values change, so the scope goes only when it does; the server then
        // rewrites the pages under it.
        await tx.execute("UPDATE page SET parent_id = ?, sort_key = ?, scope = ?, _metadata = ? WHERE id = ?", [parentId, key, to, stamp(), id]);
      }),
    rename: (id, title) => update(id, "title = ?", [title]),
    trash: (id) => update(id, "trashed_at = ?", [new Date(now()).toISOString()]),
    restore: (id) =>
      db.writeTransaction(async (tx) => {
        const at = await held(tx, id);
        if (at === undefined) return null;
        const [row] = await tx.getAll<{ trashedAt: string | null }>(`SELECT trashed_at AS trashedAt FROM ${at.table} WHERE id = ?`, [at.rowId]);
        await tx.execute(`UPDATE ${at.table} SET trashed_at = NULL, _metadata = ? WHERE id = ?`, [stamp(), at.rowId]);
        return row?.trashedAt ?? null;
      }),
  };
}

/** A role a person can have in a workspace. */
export type MemberRole = "owner" | "admin" | "member" | "guest";

/**
 * Changes to who is in a workspace (M2 PR 11a), on the membership rows the device holds, `user_id:workspace_id` on the
 * server. People join only by invite, so there is no create. Whether the writer may make the change is the server's
 * to say; a refusal goes to the "couldn't save" list.
 */
export type MemberWrites = {
  /** `keepLinks`: making someone a guest revokes their links but these (M2 PR 12d), which pass to the writer. */
  setRole: (id: string, role: MemberRole, keepLinks?: readonly string[]) => Promise<void>;
  /** Removes the person from the workspace: a DELETE carrying its opId, as PowerSync writes one for a tracked table. */
  remove: (id: string, keepLinks?: readonly string[]) => Promise<void>;
};

export function memberWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): MemberWrites {
  const stamp = (keep?: readonly string[]) => metadata(newId("o"), now(), keep);
  return {
    setRole: (id, role, keep) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE workspace_member SET role = ?, _metadata = ? WHERE id = ?", [role, stamp(keep), id]))),
    remove: (id, keep) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE workspace_member SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(keep), id]))),
  };
}

/** The workspace's own settings: whether its pages can be linked (M2 PR 12d), and its name (decision 0129). Only owners and admins may, the server says. */
export type WorkspaceWrites = { setLinks: (workspaceId: string, enabled: boolean) => Promise<void>; rename: (workspaceId: string, name: string) => Promise<void> };

export function workspaceWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): WorkspaceWrites {
  return {
    setLinks: (workspaceId, enabled) =>
      db.writeTransaction(
        async (tx) => void (await tx.execute("UPDATE workspace SET links_enabled = ?, _metadata = ? WHERE id = ?", [enabled ? 1 : 0, metadata(newId("o"), now()), workspaceId])),
      ),
    rename: (workspaceId, name) =>
      db.writeTransaction(async (tx) => void (await tx.execute("UPDATE workspace SET name = ?, _metadata = ? WHERE id = ?", [name, metadata(newId("o"), now()), workspaceId]))),
  };
}

/** What a share lets someone do with a page and everything under it. */
export type ShareLevel = "view" | "comment" | "edit";

/**
 * Shares (M2 PR 11b): a page shared with one person, the row `user_id:page_id`, as the server keys it. Setting a level
 * creates the share or changes it; whether the writer may is the server's to say.
 */
export type ShareWrites = {
  set: (pageId: string, userId: string, level: ShareLevel) => Promise<void>;
  /** Stops sharing: a DELETE carrying its opId. */
  remove: (pageId: string, userId: string) => Promise<void>;
};

export const shareId = (pageId: string, userId: string): string => `${userId}:${pageId}`;

export function shareWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): ShareWrites {
  const stamp = () => metadata(newId("o"), now());
  return {
    set: (pageId, userId, level) =>
      db.writeTransaction(async (tx) => {
        const id = shareId(pageId, userId);
        const [held] = await tx.getAll<{ id: string }>("SELECT id FROM page_share WHERE id = ?", [id]);
        if (held === undefined) await tx.execute("INSERT INTO page_share (id, page_id, user_id, level, _metadata) VALUES (?, ?, ?, ?, ?)", [id, pageId, userId, level, stamp()]);
        else await tx.execute("UPDATE page_share SET level = ?, _metadata = ? WHERE id = ?", [level, stamp(), id]);
      }),
    remove: (pageId, userId) =>
      db.writeTransaction(async (tx) => void (await tx.execute("UPDATE page_share SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), shareId(pageId, userId)]))),
  };
}

/** A link just made: its id, and its token, which this device shows once and keeps nowhere. */
export type MadeLink = { id: string; token: string };

/**
 * Read-only links (M2 PR 12c): made on the device with a new token whose hash alone is written, and revoked by
 * stamping `revoked_at`; never deleted, and never un-revoked (decision 0033). `replacing` revokes those links in the
 * same transaction, for "Replace link". Whether the writer may is the server's to say.
 */
export type LinkWrites = {
  make: (pageId: string, workspaceId: string, createdBy: string, replacing?: readonly string[]) => Promise<MadeLink>;
  revoke: (id: string) => Promise<void>;
};

export type LinkWriteOptions = WriteOptions & { newToken?: () => string; hash?: (token: string) => Promise<string> };

export function linkWrites(db: WriteDb, { now = Date.now, newId = randomId, newToken = newLinkToken, hash = linkTokenHash }: LinkWriteOptions = {}): LinkWrites {
  const stamp = () => metadata(newId("o"), now());
  const revoking = (tx: WriteTx, id: string) =>
    tx.execute("UPDATE page_link SET revoked_at = ?, _metadata = ? WHERE id = ? AND revoked_at IS NULL", [new Date(now()).toISOString(), stamp(), id]);
  return {
    make: async (pageId, workspaceId, createdBy, replacing = []) => {
      const token = newToken();
      // Hashed before the transaction: PowerSync's transaction can't wait on anything but its own statements.
      const tokenHash = await hash(token);
      const id = newId("l");
      await db.writeTransaction(async (tx) => {
        for (const old of replacing) await revoking(tx, old);
        await tx.execute("INSERT INTO page_link (id, page_id, workspace_id, created_by, token_hash, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          pageId,
          workspaceId,
          createdBy,
          tokenHash,
          stamp(),
        ]);
      });
      return { id, token };
    },
    revoke: (id) => db.writeTransaction(async (tx) => void (await revoking(tx, id))),
  };
}

/** A change the server refused, as the "couldn't save" list shows it. */
/**
 * A change the server refused, as the "couldn't save" list shows it. `name`: for a change to a database's tables (M3
 * PR 3), the row's title or the property's name as the device holds it now, since the change carries only ids.
 */
export type Unsaved = { id: string; table: string; rowId: string; op: string; data: Record<string, unknown>; status: string; reason: string | null; at: string; name?: string };

/** Names a database change by what it changed: a row's title, or a property's name. */
const nameSql = (of: string) => `CASE WHEN ${of}.row_table IN ('row_values', 'relation_edge') THEN (SELECT title FROM page WHERE page.id = ${of}.row_id)
      WHEN ${of}.row_table IN ('database_property', 'formula_definition') THEN (SELECT json_extract(property, '$.name') FROM database_property WHERE database_property.id = ${of}.row_id)
      WHEN ${of}.row_table = 'database_view' THEN (SELECT json_extract(view, '$.name') FROM database_view WHERE database_view.id = ${of}.row_id)
    END AS name`;
export const UNSAVED_SQL = `SELECT id, row_table, row_id, op, data, status, reason, at, ${nameSql("unsaved")} FROM unsaved ORDER BY at, id`;

/** At most this many waiting changes are listed; the rest are counted. */
export const WAITING_MAX = 20;
/** The changes first in the upload queue, in the same form (M1b PR 1). */
export const WAITING_SQL = `WITH q AS (
    SELECT id, json_extract(data, '$.type') AS row_table, json_extract(data, '$.id') AS row_id, json_extract(data, '$.op') AS op, json_extract(data, '$.data') AS data FROM ps_crud ORDER BY id LIMIT ${WAITING_MAX}
  ) SELECT CAST(id AS TEXT) AS id, row_table, row_id, op, data, 'waiting' AS status, NULL AS reason, '' AS at, ${nameSql("q")} FROM q ORDER BY q.id`;

type Read = <T>(sql: string, params?: unknown[]) => Promise<T[]>;

/** Reads PowerSync's upload queue and the "couldn't save" list. `ps_crud` is the queue: one row per queued change. */
export function readQueue(getAll: Read) {
  const list = async (sql: string): Promise<Unsaved[]> =>
    (await getAll<{ id: string; row_table: string; row_id: string; op: string; data: string | null; status: string; reason: string | null; at: string; name: string | null }>(sql)).map((r) => ({
      id: r.id,
      table: r.row_table,
      rowId: r.row_id,
      op: r.op,
      data: parseData(r.data),
      status: r.status,
      reason: r.reason,
      at: r.at,
      ...(typeof r.name === "string" ? { name: r.name } : {}),
    }));
  return {
    /** Pages created on this device whose creation hasn't reached the server: apps/sync doesn't know them yet. */
    creating: async (): Promise<Set<string>> =>
      new Set(
        (
          await getAll<{ id: string }>(
            // A guest's new page is queued as their guest row (M2 PR 11d), which names the page.
            `SELECT CASE json_extract(data, '$.type') WHEN 'page' THEN json_extract(data, '$.id') ELSE json_extract(data, '$.data.page_id') END AS id
              FROM ps_crud WHERE json_extract(data, '$.type') IN ('page', 'guest_page') AND json_extract(data, '$.op') = 'PUT'`,
          )
        ).map((r) => r.id),
      ),
    /** Pages taken out of the trash on this device where the server doesn't know it yet: apps/sync still refuses them. */
    restoring: async (): Promise<Set<string>> =>
      new Set(
        (
          await getAll<{ id: string }>(
            // A guest's restore is queued as their guest row, which names the page.
            `SELECT CASE json_extract(data, '$.type') WHEN 'page' THEN json_extract(data, '$.id') ELSE (SELECT page_id FROM guest_page WHERE guest_page.id = json_extract(ps_crud.data, '$.id')) END AS id
              FROM ps_crud WHERE json_extract(data, '$.type') IN ('page', 'guest_page') AND json_extract(data, '$.op') = 'PATCH' AND json_type(data, '$.data.trashed_at') = 'null'`,
          )
        ).map((r) => r.id),
      ),
    /** How many changes are waiting to upload. */
    unsent: async (): Promise<number> => (await getAll<{ n: number }>("SELECT count(*) AS n FROM ps_crud"))[0]?.n ?? 0,
    /** What is waiting to upload, the oldest first, up to WAITING_MAX. */
    waiting: () => list(WAITING_SQL),
    unsaved: () => list(UNSAVED_SQL),
  };
}

function parseData(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type Exec = (sql: string, params?: unknown[]) => Promise<unknown>;

/** A page that is gone from the device with words in it the server never had. */
export type LostWords = { pageId: string; title: string | null };
/** The entries that say so in the "couldn't save" list, one for a page however often it's found. */
export const lostEntries = (lost: readonly LostWords[], now = new Date()): Unsaved[] =>
  lost.map(({ pageId, title }) => ({ id: `lost:${pageId}`, table: "page_body", rowId: pageId, op: "PATCH", data: title === null ? {} : { title }, status: "lost", reason: null, at: now.toISOString() }));

/** Records refused changes; a change recorded twice (its upload retried) stays one entry, the latest. */
export async function recordUnsaved(execute: Exec, entries: readonly Unsaved[]): Promise<void> {
  for (const e of entries) {
    await execute("INSERT OR REPLACE INTO unsaved (id, row_table, row_id, op, data, status, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      e.id,
      e.table,
      e.rowId,
      e.op,
      JSON.stringify(e.data),
      e.status,
      e.reason,
      e.at,
    ]);
  }
}

export const dismissUnsaved = (execute: Exec, id: string) => execute("DELETE FROM unsaved WHERE id = ?", [id]).then(() => undefined);
