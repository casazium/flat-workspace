import { column, Schema, Table } from "@powersync/web";

/**
 * The device's copy of the synced rows (M2 PR 10a): one local table per query in powersync/sync-config.yaml, with the
 * columns those queries name. PowerSync keeps each as a view with an `id` column added. `TABLES` is what
 * `schema.test.ts` checks against the sync config, so a column synced but not declared here (or the other way round)
 * fails a test rather than reading as null.
 */
export const TABLES = {
  workspace: { name: column.text, links_enabled: column.integer },
  workspace_member: { workspace_id: column.text, user_id: column.text, role: column.text },
  profile: { name: column.text },
  legacy_member: { workspace_id: column.text, name: column.text, account_id: column.text },
  page: {
    workspace_id: column.text,
    parent_id: column.text,
    scope: column.text,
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
    title: column.text,
    icon: column.text,
    parent_id: column.text,
    sort_key: column.text,
    trashed_at: column.text,
  },
  // Read-only links (M2 PR 12a), revoked ones too. Their tokens' hashes are never sent to devices (see WRITE_ONLY).
  page_link: { page_id: column.text, workspace_id: column.text, created_by: column.text, created_at: column.text, revoked_at: column.text, last_viewed_at: column.text },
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
  unsaved: { localOnly: true },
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
