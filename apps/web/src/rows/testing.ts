import { DatabaseSync } from "node:sqlite";
import type { Account, Page } from "../workspace/api.ts";
import { commentWrites, readComments } from "./comments.ts";
import { databaseWrites, readDatabases } from "./databases.ts";
import { favoriteWrites, readFavorites } from "./favorites.ts";
import { notificationWrites, readNotifications } from "./notifications.ts";
import { readRows } from "./queries.ts";
import { LOCAL_TABLES, SYNCED_TABLES, TABLES, WRITE_ONLY } from "./schema.ts";

/** Tables whose changes carry metadata, as the app's schema tracks it. */
const TRACKED = new Set([
  "page",
  "workspace_member",
  "page_share",
  "guest_page",
  "page_link",
  "workspace",
  "database_property",
  "formula_definition",
  "database_view",
  "row_values",
  "relation_edge",
  "property_conflicts",
  "comment_thread",
  "comment",
  "notification",
  "notification_setting",
  "favorite",
]);

/** A change queued on the device: its row, and for a database write (M3 PR 3) its table and a cell edit's properties. */
export type Queued = { op: "PUT" | "PATCH" | "DELETE"; id: string; keepLinks?: string[]; table?: string; props?: string[]; baseRev?: number; afterOpId?: string };
import type { OnSignedOut, OpenRows, Rows, RowService } from "./store.ts";
import { dismissUnsaved, linkWrites, lostEntries, memberWrites, pageWrites, readQueue, recordUnsaved, shareId, shareWrites, workspaceWrites, type Unsaved, WAITING_MAX, type WriteTx } from "./writes.ts";

/**
 * Synced rows for tests (M2 PR 10a): the app's real queries on node:sqlite, in tables shaped as PowerSync's views are
 * (an `id` and the schema's columns). Tests put and remove rows as PowerSync would, and say when a full sync completes.
 * Writes (10b) run the app's real SQL and queue a stand-in for PowerSync's upload queue, which tests `deliver` or
 * have `refuse`d; the real queue is tested on PowerSync itself (writes.test.ts).
 */
export type FakeRows = Rows & {
  db: DatabaseSync;
  state: { cleared: boolean; closed: boolean };
  put: (table: keyof typeof TABLES, row: { id: string } & Record<string, string | number | null>) => void;
  remove: (table: keyof typeof TABLES, id: string) => void;
  /** Applies several changes, then tells listeners once, as a checkpoint does. */
  batch: (work: () => void) => void;
  /** A full sync completes: `synced()` turns true and sync listeners hear of it. */
  finishSync: () => void;
  /** The changes made on the device and not yet uploaded, oldest first. */
  queue: Queued[];
  /** The server takes every queued change. */
  deliver: () => void;
  /** The server refuses changes: they go to the "couldn't save" list, and leave the queue. */
  refuse: (entries: Unsaved[]) => Promise<void>;
  /** Makes the next write fail, as a full disk or a closed database would. */
  failNextWrite: () => void;
};

export function sqliteRows({ synced = true, userId = "u_1" }: { synced?: boolean; userId?: string } = {}): FakeRows {
  const db = new DatabaseSync(":memory:");
  const columnsOf = (table: keyof typeof TABLES) => [...Object.keys(TABLES[table]), ...Object.keys(table in WRITE_ONLY ? WRITE_ONLY[table as keyof typeof WRITE_ONLY] : {})];
  for (const table of SYNCED_TABLES) db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, ${columnsOf(table).join(", ")}${TRACKED.has(table) ? ", _metadata" : ""})`);
  for (const [name, columns] of Object.entries(LOCAL_TABLES)) db.exec(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, ${Object.keys(columns).join(", ")})`);
  // No upload queue here: `creating` and `unsent` read `queue`, below, rather than PowerSync's ps_crud.
  db.exec("CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT)");
  const changed = new Set<() => void>();
  const syncs = new Set<() => void>();
  const state = { cleared: false, closed: false, synced, quiet: 0 };
  const notify = (set: Set<() => void>) => {
    for (const listener of [...set]) listener();
  };
  const emit = () => {
    if (state.quiet === 0) notify(changed);
  };
  const subscribe = (set: Set<() => void>) => (listener: () => void) => {
    set.add(listener);
    return () => void set.delete(listener);
  };
  const getAll = async <T,>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as string[])) as T[];
  const execute = async (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as string[]));
  const reads = readRows(getAll);
  const queue: Queued[] = [];
  let failNext = false;
  // Each write is one SQLite transaction, as PowerSync's writeTransaction is, and they take turns in the order asked,
  // as PowerSync's write lock makes them.
  let turn: Promise<unknown> = Promise.resolve();
  const writeTransaction = <T,>(work: (tx: WriteTx) => Promise<T>): Promise<T> => {
    const mine = turn.then(async () => {
      if (failNext) {
        failNext = false;
        throw new Error("the database is closed");
      }
      db.exec("BEGIN");
      try {
        const result = await work({ execute, getAll });
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
    turn = mine.catch(() => undefined);
    return mine;
  };
  const real = pageWrites({ writeTransaction }, { userId });
  // The row a page's write lands on: its page row, or a guest's own row (M2 PR 11d), as writes.ts chooses.
  const rowOf = (id: string): string | undefined =>
    db.prepare("SELECT 1 FROM page WHERE id = ?").get(id) !== undefined
      ? id
      : (db.prepare("SELECT id FROM guest_page WHERE page_id = ? LIMIT 1").get(id) as { id: string } | undefined)?.id;
  const restores: Array<{ id: string; change: (typeof queue)[number] }> = [];
  const queued = (op: "PUT" | "PATCH", id: string, restore = false) => {
    const row = rowOf(id);
    if (row !== undefined) queue.push({ op, id: row });
    if (restore && row !== undefined) restores.push({ id, change: queue.at(-1)! });
    emit();
  };
  // PowerSync deletes a row whose `_deleted` is set; these plain tables have no such column, so the stand-in deletes it.
  const deleting = /^UPDATE (\w+) SET _deleted = TRUE, _metadata = \? WHERE id = \?$/;
  const withDeletes = {
    writeTransaction: <T,>(work: (tx: WriteTx) => Promise<T>) =>
      writeTransaction((tx) =>
        work({
          ...tx,
          execute: (sql, params = []) => {
            const table = deleting.exec(sql)?.[1];
            return table === undefined ? tx.execute(sql, params) : tx.execute(`DELETE FROM ${table} WHERE id = ?`, [params[1]]);
          },
        }),
      ),
  };
  const members = memberWrites(withDeletes);
  const pages = pageWrites(withDeletes, { userId });
  const allShares = () => (db.prepare("SELECT id FROM page_share ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
  const pageRow = (id: string) =>
    JSON.stringify([db.prepare("SELECT parent_id, scope, sort_key FROM page WHERE id = ?").get(id), db.prepare("SELECT parent_id, sort_key FROM guest_page WHERE page_id = ?").get(id)]);
  const shares = shareWrites(withDeletes);
  const memberRow = (id: string) => db.prepare("SELECT role FROM workspace_member WHERE id = ?").get(id) as { role: string } | undefined;
  const shareRow = (id: string) => db.prepare("SELECT level FROM page_share WHERE id = ?").get(id) as { level: string } | undefined;
  const links = linkWrites(withDeletes);
  const spaces = workspaceWrites(withDeletes);
  const liveLink = (id: string) => db.prepare("SELECT 1 FROM page_link WHERE id = ? AND revoked_at IS NULL").get(id) !== undefined;
  const queueReads = readQueue(getAll);
  // Database writes queue what PowerSync would for each statement: an INSERT is a PUT, an UPDATE that changes its row
  // a PATCH, a DELETE of a row it holds a DELETE, in order, with a cell edit's properties from its metadata.
  const recorded = {
    writeTransaction: <T,>(work: (tx: WriteTx) => Promise<T>) =>
      writeTransaction((tx) =>
        work({
          ...tx,
          execute: async (sql, params = []) => {
            // A DELETE without metadata would reach the uploader with no opId, which sets it aside unsent.
            if (/^DELETE FROM/.test(sql)) throw new Error(`a synced delete must set _deleted and _metadata: ${sql}`);
            const removal = deleting.exec(sql);
            if (removal !== null) {
              const id = String(params[1]);
              const held = db.prepare(`SELECT 1 FROM ${removal[1]} WHERE id = ?`).get(id) !== undefined;
              const result = await tx.execute(`DELETE FROM ${removal[1]} WHERE id = ?`, [id]);
              if (held) {
                queue.push({ op: "DELETE", id, table: removal[1]! });
                emit();
              }
              return result;
            }
            const insert = /^INSERT INTO (\w+) \(id,/.exec(sql);
            const update = /^UPDATE (\w+) SET .* WHERE id = \?$/.exec(sql);
            const written = insert?.[1] ?? update?.[1];
            // A table only this device has is never queued.
            const table = written !== undefined && TRACKED.has(written) ? written : undefined;
            const id = String(insert === null ? params.at(-1) : params[0]);
            const before = table === undefined ? undefined : JSON.stringify(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) ?? null);
            const result = await tx.execute(sql, params);
            if (table === undefined) return result;
            const after = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
            const rest = (row: unknown) => JSON.stringify(row === null || row === undefined ? null : { ...(row as object), _metadata: null });
            // ignoreEmptyUpdates: an update that changes nothing but its metadata isn't queued.
            if (insert === null && rest(JSON.parse(before!)) === rest(after)) return result;
            const meta = JSON.parse(String(after?.["_metadata"] ?? "{}")) as { props?: string[]; baseRev?: number; afterOpId?: string };
            queue.push({
              op: insert === null ? "PATCH" : "PUT",
              id,
              table,
              ...(meta.props === undefined ? {} : { props: meta.props }),
              ...(meta.baseRev === undefined ? {} : { baseRev: meta.baseRev }),
              ...(meta.afterOpId === undefined ? {} : { afterOpId: meta.afterOpId }),
            });
            emit();
            return result;
          },
        }),
      ),
  };
  return {
    ...reads,
    ...readDatabases(getAll),
    ...readComments(getAll),
    ...readNotifications(getAll),
    ...readFavorites(getAll),
    databaseWrites: databaseWrites(recorded, { userId }),
    commentWrites: commentWrites(recorded),
    notificationWrites: notificationWrites(recorded),
    favoriteWrites: favoriteWrites(recorded),
    unsaved: queueReads.unsaved,
    waiting: async () => queue.slice(0, WAITING_MAX).map((q, i) => ({ id: String(i), table: q.table ?? "page", rowId: q.id, op: q.op, data: {}, status: "waiting", reason: null, at: "" })),
    // New pages only: a share's PUT is queued here too, under its own `user:page` id, and a guest's new page under its guest row's.
    creating: async () =>
      new Set(
        queue
          .filter((q) => q.op === "PUT")
          .map((q) => (db.prepare("SELECT 1 FROM page WHERE id = ?").get(q.id) !== undefined ? q.id : (db.prepare("SELECT page_id FROM guest_page WHERE id = ?").get(q.id) as { page_id: string } | undefined)?.page_id))
          .filter((id) => id !== undefined),
      ),
    restoring: async () => new Set(restores.filter((r) => queue.includes(r.change)).map((r) => r.id)),
    unsent: async () => queue.length,
    writes: {
      create: async (workspaceId, parentId, section) => {
        const id = await real.create(workspaceId, parentId, section);
        queued("PUT", id);
        return id;
      },
      rename: async (id, title) => {
        await real.rename(id, title);
        queued("PATCH", id);
      },
      trash: async (id) => {
        await real.trash(id);
        queued("PATCH", id);
      },
      restore: async (id) => {
        const gone = await real.restore(id);
        queued("PATCH", id, true);
        return gone;
      },
      // Queues what PowerSync would: each share stopped, then the page's PATCH, if anything changed.
      move: async (id, parentId, section) => {
        const [shares, before] = [allShares(), pageRow(id)];
        await pages.move(id, parentId, section);
        const left = allShares();
        for (const share of shares) if (!left.includes(share)) queue.push({ op: "DELETE", id: share });
        if (pageRow(id) !== before) queue.push({ op: "PATCH", id: rowOf(id)! });
        emit();
      },
    },
    // A change that keeps links (M2 PR 12d) records them, as the real write puts them in its metadata.
    memberWrites: {
      setRole: async (id, role, keep = []) => {
        const before = memberRow(id)?.role;
        await members.setRole(id, role, keep);
        if (before !== undefined && before !== role) queue.push({ op: "PATCH", id, ...(keep.length === 0 ? {} : { keepLinks: [...keep] }) });
        emit();
      },
      remove: async (id, keep = []) => {
        const held = memberRow(id) !== undefined;
        await members.remove(id, keep);
        if (held) queue.push({ op: "DELETE", id, ...(keep.length === 0 ? {} : { keepLinks: [...keep] }) });
        emit();
      },
    },
    workspaceWrites: {
      setLinks: async (workspaceId, enabled) => {
        const before = (db.prepare("SELECT links_enabled AS v FROM workspace WHERE id = ?").get(workspaceId) as { v: number | null } | undefined)?.v;
        await spaces.setLinks(workspaceId, enabled);
        if (before !== undefined && before !== (enabled ? 1 : 0)) queue.push({ op: "PATCH", id: workspaceId });
        emit();
      },
      rename: async (workspaceId, name) => {
        const before = (db.prepare("SELECT name AS v FROM workspace WHERE id = ?").get(workspaceId) as { v: string | null } | undefined)?.v;
        await spaces.rename(workspaceId, name);
        if (before !== undefined && before !== name) queue.push({ op: "PATCH", id: workspaceId });
        emit();
      },
    },
    shareWrites: {
      set: async (pageId, userId, level) => {
        const before = shareRow(shareId(pageId, userId))?.level;
        await shares.set(pageId, userId, level);
        if (before === undefined) queue.push({ op: "PUT", id: shareId(pageId, userId) });
        else if (before !== level) queue.push({ op: "PATCH", id: shareId(pageId, userId) });
        emit();
      },
      remove: async (pageId, userId) => {
        const held = shareRow(shareId(pageId, userId)) !== undefined;
        await shares.remove(pageId, userId);
        if (held) queue.push({ op: "DELETE", id: shareId(pageId, userId) });
        emit();
      },
    },
    linkWrites: {
      make: async (pageId, workspaceId, createdBy, replacing = []) => {
        const live = replacing.filter(liveLink);
        const made = await links.make(pageId, workspaceId, createdBy, replacing);
        for (const id of live) queue.push({ op: "PATCH", id });
        queue.push({ op: "PUT", id: made.id });
        emit();
        return made;
      },
      revoke: async (id) => {
        const live = liveLink(id);
        await links.revoke(id);
        if (live) queue.push({ op: "PATCH", id });
        emit();
      },
    },
    recordLost: async (lost) => {
      await recordUnsaved(execute, lostEntries(lost));
      emit();
    },
    dismiss: async (id) => {
      await dismissUnsaved(execute, id);
      emit();
    },
    queue,
    deliver: () => {
      queue.length = 0;
      emit();
    },
    refuse: async (entries) => {
      await recordUnsaved(execute, entries);
      const ids = new Set(entries.map((e) => e.rowId));
      queue.splice(0, queue.length, ...queue.filter((q) => !ids.has(q.id)));
      emit();
    },
    failNextWrite: () => {
      failNext = true;
    },
    db,
    state,
    synced: () => state.synced,
    onChange: subscribe(changed),
    onSynced: subscribe(syncs),
    put: (table, row) => {
      const columns = ["id", ...Object.keys(TABLES[table])];
      db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => row[c] ?? null));
      emit();
    },
    remove: (table, id) => {
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      emit();
    },
    batch: (work) => {
      state.quiet++;
      try {
        work();
      } finally {
        state.quiet--;
      }
      emit();
    },
    finishSync: () => {
      state.synced = true;
      notify(syncs);
    },
    clear: async () => {
      state.cleared = true;
      for (const table of [...SYNCED_TABLES, ...Object.keys(LOCAL_TABLES)]) db.exec(`DELETE FROM ${table}`);
      queue.length = 0;
      changed.clear();
      syncs.clear();
    },
    close: async () => {
      state.closed = true;
      changed.clear();
      syncs.clear();
    },
  };
}

/**
 * Puts an account's workspaces, its own membership and profile, and a workspace's pages into the rows. A guest's pages
 * are their own rows, `user:page`, at `level` (view unless the page is in `edit`).
 */
export function mirror(rows: FakeRows, account: Account, pages: readonly Page[], workspaceId = account.workspaces[0]?.id ?? "w_1", edit: ReadonlySet<string> = new Set()): void {
  rows.batch(() => {
    for (const table of ["workspace", "workspace_member", "profile", "page", "guest_page"] as const) rows.db.exec(`DELETE FROM ${table}`);
    rows.put("profile", { id: account.user.id, name: account.user.name });
    for (const w of account.workspaces) {
      rows.put("workspace", { id: w.id, name: w.name, links_enabled: 1 });
      rows.put("workspace_member", { id: `m_${w.id}_${account.user.id}`, workspace_id: w.id, user_id: account.user.id, role: w.role });
    }
    const guest = account.workspaces.find((w) => w.id === workspaceId)?.role === "guest";
    for (const p of pages) {
      const common = { workspace_id: workspaceId, parent_id: p.parentId, title: p.title, icon: p.icon, sort_key: p.sortKey, trashed_at: p.trashedAt, ...(p.kind === undefined ? {} : { kind: p.kind }) };
      if (guest) rows.put("guest_page", { id: `${account.user.id}:${p.id}`, page_id: p.id, user_id: account.user.id, level: edit.has(p.id) ? "edit" : "view", ...common });
      else rows.put("page", { id: p.id, scope: "workspace", created_by: account.user.id, ...common });
    }
  });
}

/** A rows service that opens fake rows per user and records them (the newest is `latest()`) and every sweep. */
export function fakeOpenRows(make: (userId: string) => FakeRows = (userId) => sqliteRows({ userId })): RowService & {
  open: OpenRows;
  made: Array<{ userId: string; rows: FakeRows; signOut: OnSignedOut }>;
  swept: Array<string | null>;
  /** Whose rows were deleted by name. */
  removed: string[];
  /** Whose rows each sweep spared, in the same order. */
  spared: string[][];
  latest: () => FakeRows;
} {
  const made: Array<{ userId: string; rows: FakeRows; signOut: OnSignedOut }> = [];
  const removed: string[] = [];
  const swept: Array<string | null> = [];
  const spared: string[][] = [];
  return {
    made,
    swept,
    spared,
    removed,
    remove: async (userId) => void removed.push(userId),
    sweep: async (keep, others = new Set()) => {
      swept.push(keep);
      spared.push([...others].sort());
      return [];
    },
    open: (userId, onSignedOut) => {
      const rows = make(userId);
      made.push({ userId, rows, signOut: onSignedOut });
      return rows;
    },
    latest: () => {
      const last = made.at(-1);
      if (last === undefined) throw new Error("no rows opened yet");
      return last.rows;
    },
  };
}
