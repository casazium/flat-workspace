-- Backups (M7 PR 5; docs/design/m7-beta.md, "Backups and the restore drill"; decision 0093).

-- When the sweep first found a workspace's attachment file used by no row. The sweep deletes the file only after 7 days
-- of that, so a database restored to a moment up to a week back still finds its files; before, it went by when the file
-- was written. No foreign key: the files of a purged workspace are still on disk, and their rows go with them. A row
-- using the file again forgets it at once, so a file unused, used and unused again waits its full 7 days.
CREATE TABLE app.attachment_unused (
  workspace_id text NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  since        timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, content_hash)
);

CREATE FUNCTION app.attachment_used_again() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.attachment_unused WHERE workspace_id = NEW.workspace_id AND content_hash = NEW.content_hash;
  RETURN NEW;
END $$;
CREATE TRIGGER attachment_used_again AFTER INSERT OR UPDATE OF workspace_id, content_hash ON app.attachment
  FOR EACH ROW EXECUTE FUNCTION app.attachment_used_again();

-- Each backup run, written by the backup jobs themselves (deploy/backup): the API server emails the operator when a
-- kind hasn't succeeded for 26 hours. Kept 90 days.
CREATE SCHEMA IF NOT EXISTS meta;
CREATE TABLE meta.backup_run (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('pgbackrest_full', 'pgbackrest_diff', 'pg_dump', 'files', 'files_check', 'prune')),
  ok          boolean NOT NULL,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  detail      text NOT NULL DEFAULT '' CHECK (length(detail) <= 4000),
  CHECK (finished_at >= started_at)
);
CREATE INDEX backup_run_latest ON meta.backup_run (kind, finished_at DESC) WHERE ok;
