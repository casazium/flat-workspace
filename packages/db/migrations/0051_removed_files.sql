-- Cleaning up removed files (docs/design/removed-files.md; decision 0151). A daily check in apps/server counts the days
-- on which it finds a file named by no page, and deletes the file's row once that is 30 and no kept version shows it.

-- On how many daily checks in a row no page named the file: 0 while one does. Days are counted rather than worked out
-- from a date, so a server that was off, or a database restored from a backup, never makes a file look older than what
-- was really seen.
ALTER TABLE app.attachment
  ADD COLUMN unused_days     smallint NOT NULL DEFAULT 0 CHECK (unused_days >= 0),
  -- A version in page history that shows it, and when that version was taken. While both still match, history needn't be
  -- read for it again: an agent's version can be brought up to date in place, which changes when it was taken. No
  -- foreign key: a version that is gone just no longer matches.
  ADD COLUMN kept_by_version text,
  ADD COLUMN kept_by_taken   timestamptz,
  ADD CONSTRAINT attachment_kept_by CHECK ((kept_by_version IS NULL) = (kept_by_taken IS NULL));

-- When each workspace's files were last counted, written with the counts: a day counts once, however often the server
-- starts, and a gap of days starts the counts again.
CREATE TABLE app.file_check (
  workspace_id text PRIMARY KEY REFERENCES app.workspace (id) ON DELETE CASCADE,
  checked_at   timestamptz NOT NULL,
  -- When a check last got to its end, deletions included: far behind, someone must look at why.
  completed_at timestamptz
);

-- Of the bytes a workspace stores, those only removed files hold: each distinct file once, as app.workspace_attachment_bytes
-- counts them, and only when every use of it is removed, since only that gives space back.
CREATE FUNCTION app.workspace_removed_bytes(workspace text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(size), 0)::bigint
    FROM (SELECT max(size) AS size FROM app.attachment WHERE workspace_id = workspace GROUP BY content_hash HAVING bool_and(unused_days > 0)) AS files
$$;
