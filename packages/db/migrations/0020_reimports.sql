-- Re-imports (M4 PR 4; docs/design/m4-import.md, "Re-imports"; decision 0063).
--
-- Importing an export again (the same source key) skips what didn't change, adds what's new, and updates what changed
-- unless it was edited in the workspace since. For a page, `import_item.body_hash` says what was written; for a
-- database, these record how each column was read and each row's cells as written, so a re-import can tell a cell the
-- export changed from one a member changed.

-- A database's columns as the import wrote them: [{name, property, choice}], and the column its row titles came from.
ALTER TABLE app.import_item ADD COLUMN columns jsonb;
ALTER TABLE app.import_item ADD CONSTRAINT import_item_columns CHECK (columns IS NULL OR (kind = 'database' AND jsonb_typeof(columns) = 'object'));

-- Each row an import wrote into a database, with its place in the export and its cells as written (property id to
-- value). Deleting the row's page, or the database's import record, deletes it.
CREATE TABLE app.import_row (
  workspace_id text NOT NULL,
  source_key   text NOT NULL,
  path         text NOT NULL,
  page_id      text PRIMARY KEY REFERENCES app.page (id) ON DELETE CASCADE,
  position     integer NOT NULL CHECK (position >= 0),
  title        text NOT NULL,
  cells        jsonb NOT NULL CHECK (jsonb_typeof(cells) = 'object'),
  FOREIGN KEY (workspace_id, source_key, path) REFERENCES app.import_item (workspace_id, source_key, path) ON DELETE CASCADE
);
CREATE INDEX import_row_item ON app.import_row (workspace_id, source_key, path, position);
