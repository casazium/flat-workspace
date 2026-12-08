import { keyAfter } from "@workspace/schema/order";

/**
 * Page writes on the device (M2 PR 10b; docs/design/m2-sync.md, "Writes"). Each change is written to the local `page`
 * table with `_metadata` set to `{ opId, createdAt }`, and PowerSync queues it for `POST /api/sync/upload` (upload.ts).
 * The server checks and applies it, then sends the page back; until then the device shows its own change.
 *
 * The server decides who created a page and when it was trashed, so a new page leaves `created_by` empty and a trash
 * stamp is only a marker. A PUT carries only the columns that aren't null, so an empty parent isn't sent.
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

/** A random id, `prefix_` and 16 base64url characters, the shape apps/server's own ids have. */
export function randomId(prefix: string, random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const bytes = random(new Uint8Array(12));
  const text = btoa(String.fromCharCode(...bytes));
  return `${prefix}_${text.replaceAll("+", "-").replaceAll("/", "_")}`;
}

export const metadata = (opId: string, createdAt: number): string => JSON.stringify({ opId, createdAt });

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
  restore: (id: string) => Promise<void>;
};

export function pageWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): PageWrites {
  const stamp = () => metadata(newId("o"), now());
  // A change to a page the device doesn't hold updates nothing, so nothing is queued.
  const update = (id: string, set: string, values: unknown[]) =>
    db.writeTransaction(async (tx) => void (await tx.execute(`UPDATE page SET ${set}, _metadata = ? WHERE id = ?`, [...values, stamp(), id])));
  return {
    create: (workspaceId, parentId, section = "workspace") =>
      db.writeTransaction(async (tx) => {
        // Trashed siblings keep their keys, as on the server, so a restored page doesn't share one. Top-level pages of
        // both sections share one order, so a page moved between them later keeps a key no other page has.
        const [last] = await tx.getAll<{ key: string }>("SELECT sort_key AS key FROM page WHERE workspace_id = ? AND parent_id IS ? ORDER BY sort_key DESC LIMIT 1", [workspaceId, parentId]);
        const [parent] = parentId === null ? [] : await tx.getAll<{ scope: string }>("SELECT scope FROM page WHERE id = ?", [parentId]);
        const scope: Section = parent === undefined ? section : parent.scope === "private" ? "private" : "workspace";
        const id = newId("p");
        await tx.execute("INSERT INTO page (id, workspace_id, parent_id, scope, title, sort_key, _metadata) VALUES (?, ?, ?, ?, '', ?, ?)", [
          id,
          workspaceId,
          parentId,
          scope,
          keyAfter(last?.key ?? null),
          stamp(),
        ]);
        return id;
      }),
    rename: (id, title) => update(id, "title = ?", [title]),
    trash: (id) => update(id, "trashed_at = ?", [new Date(now()).toISOString()]),
    restore: (id) => update(id, "trashed_at = NULL", []),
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
  setRole: (id: string, role: MemberRole) => Promise<void>;
  /** Removes the person from the workspace: a DELETE carrying its opId, as PowerSync writes one for a tracked table. */
  remove: (id: string) => Promise<void>;
};

export function memberWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): MemberWrites {
  const stamp = () => metadata(newId("o"), now());
  return {
    setRole: (id, role) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE workspace_member SET role = ?, _metadata = ? WHERE id = ?", [role, stamp(), id]))),
    remove: (id) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE workspace_member SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), id]))),
  };
}

/** What a share lets someone do with a page and everything under it. */
export type ShareLevel = "view" | "edit";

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

/** A change the server refused, as the "couldn't save" list shows it. */
export type Unsaved = { id: string; table: string; rowId: string; op: string; data: Record<string, unknown>; status: string; reason: string | null; at: string };

type Read = <T>(sql: string, params?: unknown[]) => Promise<T[]>;

/** Reads PowerSync's upload queue and the "couldn't save" list. `ps_crud` is the queue: one row per queued change. */
export function readQueue(getAll: Read) {
  return {
    /** Pages created on this device whose creation hasn't reached the server: apps/sync doesn't know them yet. */
    creating: async (): Promise<Set<string>> =>
      new Set(
        (await getAll<{ id: string }>("SELECT json_extract(data, '$.id') AS id FROM ps_crud WHERE json_extract(data, '$.type') = 'page' AND json_extract(data, '$.op') = 'PUT'")).map(
          (r) => r.id,
        ),
      ),
    /** How many changes are waiting to upload. */
    unsent: async (): Promise<number> => (await getAll<{ n: number }>("SELECT count(*) AS n FROM ps_crud"))[0]?.n ?? 0,
    unsaved: async (): Promise<Unsaved[]> =>
      (
        await getAll<{ id: string; row_table: string; row_id: string; op: string; data: string | null; status: string; reason: string | null; at: string }>(
          "SELECT id, row_table, row_id, op, data, status, reason, at FROM unsaved ORDER BY at, id",
        )
      ).map((r) => ({ id: r.id, table: r.row_table, rowId: r.row_id, op: r.op, data: parseData(r.data), status: r.status, reason: r.reason, at: r.at })),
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
