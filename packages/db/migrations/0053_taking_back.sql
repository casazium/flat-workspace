-- Taking an import back (docs/design/guided-import.md, part 4; decision 0154).
--
-- What each import made, as it was written, so an import can be taken back without what was changed since. Written with
-- each batch; gone with the job's record, 30 days after the import ended. No reference to the page: a row deleted for
-- good since is a change to its table, and has to be seen as one. Imports from before this have none of it, and
-- aren't offered.
CREATE TABLE app.import_made (
  job_id    text NOT NULL REFERENCES app.import_job (id) ON DELETE CASCADE,
  page_id   text NOT NULL,
  parent_id text,
  -- Of the page, and of a row's cells or a table's columns and views, as imports/back.ts reads them.
  mark      text NOT NULL,
  -- Of the stored body's bytes, and of its content as `import_item.body_hash`; null for a page made without one.
  body_mark text,
  body_hash text,
  PRIMARY KEY (job_id, page_id)
);

ALTER TABLE app.import_job
  -- How many of its batches recorded what they made. Fewer than were written, and a server from before this wrote some
  -- of it, so what it made isn't known and it can't be taken back.
  ADD COLUMN recorded integer NOT NULL DEFAULT 0,
  -- It changed something an earlier import made, so it can't be taken back.
  ADD COLUMN changed_earlier boolean NOT NULL DEFAULT false,
  -- When it was taken back and what went: {at, pages, databases, rows, stayed}.
  ADD COLUMN taken_back jsonb CHECK (taken_back IS NULL OR jsonb_typeof(taken_back) = 'object');

-- When the page went to the trash, for one there when its import was taken back. While that's when it did, importing the
-- export again makes the page anew; restored, or trashed again by hand since, it's a page like any other.
ALTER TABLE app.import_item ADD COLUMN taken_back_at timestamptz;
