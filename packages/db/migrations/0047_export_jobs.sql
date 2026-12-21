-- Whole-workspace exports (docs/design/workspace-export.md, "Making the export"; decision 0120).
--
-- A person asks for an export, the server takes a snapshot of what they can open, writes it as a ZIP in the exports
-- folder beside the attachments, and they download it within a day. The row says how far it got; the ZIP is on disk
-- under the row's id, named by its token, and no backup holds it. Not synced to devices.
CREATE TABLE app.export_job (
  id            text PRIMARY KEY CHECK (id ~ '^x_[A-Za-z0-9_-]{22}$'),
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  -- Whose view it is, and the only one who may download it. Their account's deletion takes the row, and the sweep the file.
  created_by    text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  -- 'workspace': an owner's or admin's view of the whole workspace. 'private': only a member's own Private pages.
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  state         text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'ready', 'failed', 'cancelled', 'deleted')),
  -- Why it failed, was cancelled or was deleted, in words for the person.
  problem       text CHECK (length(problem) <= 2000),
  -- Pages and files written, of the total, while it runs.
  done          integer NOT NULL DEFAULT 0 CHECK (done >= 0),
  total         integer CHECK (total >= 0),
  -- The ZIP's size, once ready.
  bytes         bigint CHECK (bytes >= 0),
  -- How often a server has started it: one that keeps bringing servers down is given up.
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- The server running it holds it by a token of its own until then; once that lapses another may take it over. The
  -- token also names the ZIP, so two servers never write to one file.
  token         text CHECK (token ~ '^[0-9a-f]{32}$'),
  lease_until   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  -- When a ready export is deleted.
  expires_at    timestamptz,
  -- The operating system's user who ran `admin export`, for an export made on the server rather than in the app.
  operator      text CHECK (length(operator) BETWEEN 1 AND 200),
  CHECK (state <> 'running' OR token IS NOT NULL),
  CHECK (state <> 'ready' OR (token IS NOT NULL AND bytes IS NOT NULL AND expires_at IS NOT NULL))
);
-- One export under way per person.
CREATE UNIQUE INDEX export_job_open ON app.export_job (created_by) WHERE state IN ('queued', 'running');
CREATE INDEX export_job_person ON app.export_job (created_by, created_at);
CREATE INDEX export_job_workspace ON app.export_job (workspace_id);
CREATE INDEX export_job_live ON app.export_job (state) WHERE state IN ('queued', 'running', 'ready');
