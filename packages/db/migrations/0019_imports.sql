-- Import jobs (M4 PR 2; docs/design/m4-import.md, "Jobs" and "Re-imports"; decision 0061).
--
-- A member uploads an export's files to a job, the server reads them with the importer and keeps a preview, the member
-- confirms how each table becomes a database, and the server writes pages, databases, rows and attachments in batches,
-- each batch one transaction through the upload endpoint's checks, with the member as the writer. The raw files live
-- in the API's file store only while the job is open; the preview and the result stay with the job.
CREATE TABLE app.import_job (
  id            text PRIMARY KEY CHECK (id ~ '^j_[A-Za-z0-9_-]{16,64}$'),
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  -- The member who started it, and whose access every batch is checked against. A deleted account stops the job.
  created_by    text REFERENCES auth."user" (id) ON DELETE SET NULL,
  -- Where the pages go: under a page, at the top level, or in the member's Private section.
  destination   text NOT NULL CHECK (destination IN ('page', 'top', 'private')),
  -- Deleting the page empties this, and the job then stops at its next batch, as it does for lost access.
  parent_id     text REFERENCES app.page (id) ON DELETE SET NULL,
  -- Names the export, so a later import of it is known as a re-import (refused until M4 PR 4).
  source_key    text NOT NULL CHECK (length(source_key) BETWEEN 1 AND 300),
  state         text NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading', 'reading', 'ready', 'writing', 'done', 'failed', 'cancelled')),
  -- Why a job failed or was cancelled, in words for the member.
  problem       text CHECK (problem IS NULL OR length(problem) <= 2000),
  -- After reading: the importer's report and each database's columns. After starting: the confirmed column choices.
  preview       jsonb,
  choices       jsonb,
  -- Writing: batches committed of the total. The batch that commits also moves the cursor, so a restart resumes exactly.
  cursor        integer NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  batches       integer CHECK (batches IS NULL OR batches >= 0),
  -- What was written and what wasn't, kept 30 days after the job ends.
  result        jsonb,
  -- A server running the job holds it until then; another server may take it over once it lapses.
  lease_until   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
-- One open job per workspace: access changes and re-imports then serialize simply.
CREATE UNIQUE INDEX import_job_open ON app.import_job (workspace_id) WHERE state IN ('uploading', 'reading', 'ready', 'writing');
CREATE INDEX import_job_runnable ON app.import_job (lease_until) WHERE state IN ('reading', 'writing');
CREATE INDEX import_job_finished ON app.import_job (finished_at) WHERE finished_at IS NOT NULL;

-- The files uploaded to a job: each declared with its size when its first piece arrives, and filled in order.
CREATE TABLE app.import_file (
  job_id   text NOT NULL REFERENCES app.import_job (id) ON DELETE CASCADE,
  path     text NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
  size     bigint NOT NULL CHECK (size >= 0),
  received bigint NOT NULL DEFAULT 0 CHECK (received >= 0 AND received <= size),
  PRIMARY KEY (job_id, path)
);

-- What each import made, by the file it came from, for re-imports (M4 PR 4): unchanged files are skipped, and a page
-- edited since it was written is never overwritten. Kept after the job is gone; deleting the page deletes its record.
CREATE TABLE app.import_item (
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  source_key   text NOT NULL,
  path         text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('page', 'database')),
  page_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  job_id       text NOT NULL,
  source_hash  text,
  output_hash  text NOT NULL,
  -- sha-256 of the body as written, so a re-import can tell whether the page was edited since.
  body_hash    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, source_key, path)
);
CREATE INDEX import_item_page ON app.import_item (page_id);

-- An import's files count toward the workspace's storage while the job is open, by their declared size, as soon as
-- they are declared: an upload can't overrun the quota a piece at a time. `except_job` leaves one job out, so a job
-- storing its own attachments isn't counted twice.
CREATE FUNCTION app.workspace_import_bytes(workspace text, except_job text DEFAULT NULL) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(f.size), 0)::bigint FROM app.import_file f JOIN app.import_job j ON j.id = f.job_id
  WHERE j.workspace_id = workspace AND j.state IN ('uploading', 'reading', 'ready', 'writing') AND j.id IS DISTINCT FROM except_job
$$;
