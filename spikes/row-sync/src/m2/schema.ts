import { column, Schema, Table } from "@powersync/node";

/**
 * The client's local tables for M2's page model. `page` tracks metadata, so each queued write can carry
 * its opId, and a delete is written as `UPDATE page SET _deleted = 1, _metadata = ?` to carry it too.
 */
const pageColumns = {
  workspace_id: column.text,
  scope: column.text,
  scope_id: column.text,
  owner_id: column.text,
  parent_id: column.text,
  title: column.text,
  icon: column.text,
  sort_key: column.text,
  trashed_at: column.text,
};

export const PageSchema = new Schema({
  page: new Table(pageColumns, { trackMetadata: true, ignoreEmptyUpdates: true }),
  guest_page: new Table(
    {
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
    { trackMetadata: true, ignoreEmptyUpdates: true },
  ),
  member: new Table({ workspace_id: column.text, user_id: column.text, role: column.text }),
  workspace: new Table({ name: column.text }),
});

export const PAGE_COLUMNS = Object.keys(pageColumns);
