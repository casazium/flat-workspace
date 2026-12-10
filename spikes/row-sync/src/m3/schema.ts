import { column, Schema, Table } from "@powersync/node";

/**
 * The device's local tables for M3's databases. The three written tables track metadata, so each queued write
 * carries its opId and the contract's `props`, `baseRev` and `afterOpId` (ops.ts).
 */
const written = { trackMetadata: true, ignoreEmptyUpdates: true } as const;

export const DatabaseSchema = new Schema({
  database_property: new Table({ workspace_id: column.text, database_id: column.text, position: column.text, property: column.text }, written),
  formula_definition: new Table(
    { workspace_id: column.text, database_id: column.text, language_version: column.integer, source: column.text, rev: column.integer, updated_by: column.text },
    written,
  ),
  row_values: new Table({ workspace_id: column.text, database_id: column.text, cells: column.text }, written),
  property_conflicts: new Table({
    workspace_id: column.text,
    property_id: column.text,
    author_id: column.text,
    source: column.text,
    language_version: column.integer,
    base_rev: column.integer,
  }),
  member: new Table({ workspace_id: column.text, user_id: column.text, role: column.text }),
  workspace: new Table({ name: column.text }),
});
