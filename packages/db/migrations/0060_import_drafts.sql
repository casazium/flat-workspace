-- What a member has chosen for an import's tables, saved as they choose, so closing the tab loses nothing
-- (docs/design/guided-import.md, part 3; decision 0198). Only while the import waits to be started: starting,
-- cancelling or ending it empties this, as it names files of the export.
ALTER TABLE app.import_job ADD COLUMN draft jsonb CHECK (draft IS NULL OR jsonb_typeof(draft) = 'object');
