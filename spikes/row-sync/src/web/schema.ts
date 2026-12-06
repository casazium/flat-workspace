import { column, Schema, Table } from "@powersync/web";

/** The local schema for the browser client: the same tables and index as the Node client's (src/powersync.ts). */
export const WebSchema = new Schema({
  db_row: new Table(
    {
      workspace_id: column.text,
      database_id: column.text,
      title: column.text,
      status: column.text,
      priority: column.integer,
      due_date: column.text,
      assignee: column.text,
      position: column.real,
    },
    { indexes: { view: ["status", "priority", "due_date", "position"] } },
  ),
  member: new Table({ workspace_id: column.text, user_id: column.text, role: column.text }),
  workspace: new Table({ name: column.text }),
});
