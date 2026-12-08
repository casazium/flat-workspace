import { DatabaseSync } from "node:sqlite";
import type { Account, Page } from "../workspace/api.ts";
import { readRows } from "./queries.ts";
import { SYNCED_TABLES, TABLES } from "./schema.ts";
import type { OpenRows, Rows, RowService } from "./store.ts";

/**
 * Synced rows for tests (M2 PR 10a): the app's real queries on node:sqlite, in tables shaped as PowerSync's views are
 * (an `id` and the schema's columns). Tests put and remove rows as PowerSync would, and say when a full sync completes.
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
};

export function sqliteRows({ synced = true }: { synced?: boolean } = {}): FakeRows {
  const db = new DatabaseSync(":memory:");
  for (const table of SYNCED_TABLES) db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, ${Object.keys(TABLES[table]).join(", ")})`);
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
  const reads = readRows(async <T,>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as string[])) as T[]);
  return {
    ...reads,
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
      for (const table of SYNCED_TABLES) db.exec(`DELETE FROM ${table}`);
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

/** Puts an account's workspaces, its own membership and profile, and a workspace's pages into the rows. */
export function mirror(rows: FakeRows, account: Account, pages: readonly Page[], workspaceId = account.workspaces[0]?.id ?? "w_1"): void {
  rows.batch(() => {
    for (const table of ["workspace", "workspace_member", "profile", "page", "guest_page"] as const) rows.db.exec(`DELETE FROM ${table}`);
    rows.put("profile", { id: account.user.id, name: account.user.name });
    for (const w of account.workspaces) {
      rows.put("workspace", { id: w.id, name: w.name, links_enabled: 1 });
      rows.put("workspace_member", { id: `m_${w.id}_${account.user.id}`, workspace_id: w.id, user_id: account.user.id, role: w.role });
    }
    const guest = account.workspaces.find((w) => w.id === workspaceId)?.role === "guest";
    for (const p of pages) {
      const common = { workspace_id: workspaceId, parent_id: p.parentId, title: p.title, icon: p.icon, sort_key: p.sortKey, trashed_at: p.trashedAt };
      if (guest) rows.put("guest_page", { id: `g_${p.id}`, page_id: p.id, user_id: account.user.id, level: "view", ...common });
      else rows.put("page", { id: p.id, scope: "workspace", created_by: account.user.id, ...common });
    }
  });
}

/** A rows service that opens fake rows per user and records them (the newest is `latest()`) and every sweep. */
export function fakeOpenRows(make: (userId: string) => FakeRows = () => sqliteRows()): RowService & {
  open: OpenRows;
  made: Array<{ userId: string; rows: FakeRows; signOut: () => void }>;
  swept: Array<string | null>;
  latest: () => FakeRows;
} {
  const made: Array<{ userId: string; rows: FakeRows; signOut: () => void }> = [];
  const swept: Array<string | null> = [];
  return {
    made,
    swept,
    sweep: async (keep) => {
      swept.push(keep);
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
