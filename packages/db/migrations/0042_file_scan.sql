-- What the malware scanner said of each file (M7 PR 6c; docs/design/m7-6c-scanning.md; decision 0097).

-- Keyed by workspace and hash, as files are kept: one workspace's verdicts say nothing of another's files. A file
-- never scanned (from before this, until the nightly rescan reaches it) has no row. The sweep deletes a file's row
-- with the file; a workspace's go with it.
CREATE TABLE app.file_scan (
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  verdict      text NOT NULL CHECK (verdict IN ('clean', 'infected')),
  -- clamd's name for what it found, only for an infected file.
  signature    text CHECK ((verdict = 'infected') = (signature IS NOT NULL) AND signature ~ '^[!-~]{1,200}$'),
  -- clamd's version line, with its signatures' version and date, when the scanner gave it.
  engine       text CHECK (length(engine) BETWEEN 1 AND 300),
  scanned_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, content_hash)
);
-- The rescan takes the files scanned longest ago first.
CREATE INDEX file_scan_due ON app.file_scan (scanned_at);

-- When an import first had to wait for the scanner since its last batch: it gives up an hour later. Cleared by a batch.
ALTER TABLE app.import_job ADD COLUMN scanner_waiting_since timestamptz;
