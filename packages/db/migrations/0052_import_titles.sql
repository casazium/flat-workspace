-- The title each page was imported with (decision 0153), so importing an export again can tell a page renamed in the
-- workspace from one the export renamed. Null for pages imported before this, whose title as written isn't known.
ALTER TABLE app.import_item ADD COLUMN title text;
