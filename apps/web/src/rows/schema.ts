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
  legacy_member: { workspace_id: column.text, name: column.text },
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
} as const;

export const SYNCED_TABLES = Object.keys(TABLES) as Array<keyof typeof TABLES>;

export const AppSchema = new Schema({
  workspace: new Table(TABLES.workspace),
  workspace_member: new Table(TABLES.workspace_member, { indexes: { by_user: ["user_id"], by_workspace: ["workspace_id"] } }),
  profile: new Table(TABLES.profile),
  legacy_member: new Table(TABLES.legacy_member, { indexes: { by_workspace: ["workspace_id"] } }),
  page: new Table(TABLES.page, { indexes: { by_workspace: ["workspace_id", "scope", "trashed_at"] } }),
  page_share: new Table(TABLES.page_share, { indexes: { by_page: ["page_id"] } }),
  guest_page: new Table(TABLES.guest_page, { indexes: { by_workspace: ["workspace_id", "trashed_at"] } }),
});
