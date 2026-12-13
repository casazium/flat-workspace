import { column, Schema, Table } from "@powersync/web";

/**
 * The device's copy of the synced rows (M2 PR 10a): one local table per query in powersync/sync-config.yaml, with the
 * columns those queries name. PowerSync keeps each as a view with an `id` column added. `TABLES` is what
 * `schema.test.ts` checks against the sync config, so a column synced but not declared here (or the other way round)
 * fails a test rather than reading as null.
 */
export const TABLES = {
  // `slack_team`: the Slack team it's connected to, while messages can be sent there (M5 PR 5); the server writes it.
  workspace: { name: column.text, links_enabled: column.integer, slack_team: column.text },
  workspace_member: { workspace_id: column.text, user_id: column.text, role: column.text },
  profile: { name: column.text },
  legacy_member: { workspace_id: column.text, name: column.text, account_id: column.text },
  page: {
    workspace_id: column.text,
    parent_id: column.text,
    scope: column.text,
    // A page, a database or a row (M3 PR 2), fixed when it is made.
    kind: column.text,
    title: column.text,
    icon: column.text,
    sort_key: column.text,
    trashed_at: column.text,
    created_by: column.text,
  },
  page_share: { page_id: column.text, user_id: column.text, level: column.text },
  guest_page: {
    user_id: column.text,
    page_id: column.text,
    workspace_id: column.text,
    level: column.text,
    /** The page's kind (M3 PR 6a's migration 0016): a guest's databases are rows here; their rows are in `page`. */
    kind: column.text,
    title: column.text,
    icon: column.text,
    parent_id: column.text,
    sort_key: column.text,
    trashed_at: column.text,
  },
  // Read-only links (M2 PR 12a), revoked ones too. Their tokens' hashes are never sent to devices (see WRITE_ONLY).
  page_link: { page_id: column.text, workspace_id: column.text, created_by: column.text, created_at: column.text, revoked_at: column.text, last_viewed_at: column.text },
  // Databases (M3 PR 2; docs/design/m3-databases.md). JSON columns are text on the device: a property, a view, and a
  // row's cells keyed by property id, with what a type change set aside in `unconverted`.
  database_property: { database_id: column.text, workspace_id: column.text, position: column.text, property: column.text },
  formula_definition: {
    database_id: column.text,
    workspace_id: column.text,
    language_version: column.integer,
    source: column.text,
    rev: column.integer,
    disabled: column.integer,
    updated_by: column.text,
    updated_at: column.text,
  },
  database_view: { database_id: column.text, workspace_id: column.text, position: column.text, view: column.text },
  row_values: { database_id: column.text, workspace_id: column.text, cells: column.text, unconverted: column.text },
  relation_edge: { database_id: column.text, workspace_id: column.text, property_id: column.text, from_row: column.text, to_row: column.text },
  // Formula sources of this person's that lost a race, for them alone; they dismiss them by deleting.
  property_conflicts: { workspace_id: column.text, property_id: column.text, source: column.text, language_version: column.integer, base_rev: column.integer, created_at: column.text },
  /** The server's graph status of a shared database's formulas and rollups, for guests only (M3 PR 6c, decision 0053). */
  formula_graph_status: { database_id: column.text, state: column.text, effective_version: column.integer, date_target: column.integer },
  // Comments (M5 PR 1): a thread on a block of a page, its anchor (Yjs relative positions, base64) and the quoted text;
  // a comment's body is our comment schema's JSON. A guest's copies arrive in these same tables.
  comment_thread: {
    page_id: column.text,
    workspace_id: column.text,
    block_id: column.text,
    anchor_start: column.text,
    anchor_end: column.text,
    quote: column.text,
    resolved_at: column.text,
    resolved_by: column.text,
    created_by: column.text,
    created_at: column.text,
  },
  comment: { thread_id: column.text, page_id: column.text, workspace_id: column.text, author_id: column.text, body: column.text, edited_at: column.text, created_at: column.text },
  // The reader's own notifications (M5 PR 2): the server makes and deletes them, the device marks them read.
  notification: {
    workspace_id: column.text,
    page_id: column.text,
    kind: column.text,
    thread_id: column.text,
    block_id: column.text,
    actor_id: column.text,
    excerpt: column.text,
    created_at: column.text,
    read_at: column.text,
  },
  // What the reader chose about a workspace's notifications (M5 PRs 3 and 5), by `user:workspace`; no row, or no
  // value, is on.
  notification_setting: { workspace_id: column.text, email: column.integer, slack: column.integer },
  // The pages the reader starred (M1b PR 1), by `user:page`.
  favorite: { workspace_id: column.text, page_id: column.text, sort_key: column.text },
} as const;

/**
 * Columns the device writes but the server never sends back (M2 PR 12c): a new link's token hash goes up with the link
 * and is null once the server's copy of the row arrives. The device's table has them; the sync config doesn't.
 */
export const WRITE_ONLY = { page_link: { token_hash: column.text } } as const;

export const SYNCED_TABLES = Object.keys(TABLES) as Array<keyof typeof TABLES>;

/**
 * Tables only this device has (M2 PR 10b), never synced: `unsaved` is the "couldn't save" list, one row per change the
 * server refused, keyed by the change's opId so a retried upload records it once.
 */
export const LOCAL_TABLES = {
  unsaved: { row_table: column.text, row_id: column.text, op: column.text, data: column.text, status: column.text, reason: column.text, at: column.text },
  /**
   * A formula's last edit from this device (M3 PR 5b), by property id: its opId and the revision the device held when
   * it was made. While the device still holds that revision, the server's answer hasn't synced back, so the next edit
   * continues the chain (`afterOpId`) rather than conflict with this device's own edit.
   */
  formula_chain: { op_id: column.text, base_rev: column.integer },
} as const;

/**
 * Each table's options. Pages are written on the device (10b), so `page` tracks metadata: every write sets `_metadata`
 * to `{ opId, createdAt }`, which reaches the upload with the change. An update that changes nothing but the metadata
 * isn't queued. A guest writes their own `guest_page` rows instead (M2 PR 11d), so that table tracks metadata too.
 */
const OPTIONS = {
  // Owners and admins switch links on and off (M2 PR 12d).
  workspace: { trackMetadata: true, ignoreEmptyUpdates: true },
  workspace_member: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_user: ["user_id"], by_workspace: ["workspace_id"] } },
  profile: {},
  legacy_member: { indexes: { by_workspace: ["workspace_id"] } },
  page: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_workspace: ["workspace_id", "scope", "trashed_at"], by_parent: ["workspace_id", "parent_id", "sort_key"] } },
  page_share: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_page: ["page_id"] } },
  guest_page: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_workspace: ["workspace_id", "trashed_at"], by_page: ["page_id"], by_parent: ["workspace_id", "parent_id", "sort_key"] } },
  // Links are made and revoked on the device (M2 PR 12c).
  page_link: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_page: ["page_id"] } },
  // Databases are written on the device (M3), each write with its metadata: a cell edit lists its properties in it.
  database_property: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_database: ["database_id", "position"] } },
  formula_definition: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_database: ["database_id"] } },
  database_view: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_database: ["database_id", "position"] } },
  row_values: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_database: ["database_id"] } },
  relation_edge: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_database: ["database_id"], by_from: ["from_row"], by_to: ["to_row"] } },
  property_conflicts: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_property: ["property_id"] } },
  formula_graph_status: { indexes: { by_database: ["database_id"] } },
  comment_thread: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_page: ["page_id", "created_at"] } },
  comment: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_thread: ["thread_id", "created_at"], by_page: ["page_id"] } },
  notification: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_workspace: ["workspace_id", "created_at"] } },
  notification_setting: { trackMetadata: true, ignoreEmptyUpdates: true },
  favorite: { trackMetadata: true, ignoreEmptyUpdates: true, indexes: { by_workspace: ["workspace_id", "sort_key"] } },
  unsaved: { localOnly: true },
  formula_chain: { localOnly: true },
} as const;

/** PowerSync's schema classes: @powersync/web's in the app, @powersync/node's in tests that run a real queue. */
export type SchemaLib<S> = {
  Schema: new (tables: Record<string, never>) => S;
  Table: new (columns: Record<string, unknown>, options?: Record<string, unknown>) => unknown;
};

/** The device's schema, built with either library's classes, so the tests' database is the app's. */
export function appSchema<S>({ Schema: S, Table: T }: SchemaLib<S>): S {
  const all = { ...TABLES, ...LOCAL_TABLES, page_link: { ...TABLES.page_link, ...WRITE_ONLY.page_link } };
  const tables = Object.fromEntries(Object.entries(all).map(([name, columns]) => [name, new T(columns, OPTIONS[name as keyof typeof OPTIONS])]));
  return new S(tables as Record<string, never>);
}

export const AppSchema = appSchema({ Schema, Table } as unknown as SchemaLib<Schema>);
