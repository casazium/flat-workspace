-- API tokens, for the MCP server (M6 PR 3a; docs/design/m6-ai-mcp.md, "API tokens"; decision 0083).
-- Neither table is in the powersync publication or a table uploads write: only the server's token routes and the
-- token check read and change them, so a device never holds a token's hash or anyone else's tokens.

-- A token a member made for themselves in one workspace. The token itself (`fw_` and 32 random bytes, base64url) is
-- shown once and never stored: `hash` is its SHA-256, `prefix` its first characters, to tell tokens apart. `level`
-- is what it may do: read; read and write; read, write and trash. A revoked token stays as a row so the activity list
-- and history can still name it, and is deleted 90 days after it stops working.
CREATE TABLE app.api_token (
  id           text PRIMARY KEY CHECK (id ~ '^tok_[A-Za-z0-9_-]{16,64}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND name = btrim(name)),
  level        text NOT NULL CHECK (level IN ('read', 'write', 'trash')),
  hash         bytea NOT NULL UNIQUE CHECK (length(hash) = 32),
  prefix       text NOT NULL CHECK (prefix ~ '^fw_[A-Za-z0-9_-]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz CHECK (expires_at IS NULL OR expires_at > created_at),
  last_used_at timestamptz,
  -- Revoked by its person or an owner or admin (`revoked_by`), or by the server when its person stopped being a
  -- member who may have tokens (`revoked_by` null).
  revoked_at   timestamptz,
  revoked_by   text REFERENCES auth."user" (id) ON DELETE SET NULL,
  CHECK (revoked_by IS NULL OR revoked_at IS NOT NULL)
);
CREATE INDEX api_token_workspace ON app.api_token (workspace_id, created_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX api_token_person ON app.api_token (user_id, workspace_id) WHERE revoked_at IS NULL;
CREATE INDEX api_token_stopped ON app.api_token (COALESCE(revoked_at, expires_at));

-- A person's tokens stop when they leave the workspace or become a guest, and don't come back if they are invited
-- again or made a member again: they make new ones.
CREATE FUNCTION app.api_token_member_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.removed_at IS NOT NULL OR NEW.role = 'guest' THEN
    UPDATE app.api_token SET revoked_at = now()
     WHERE workspace_id = OLD.workspace_id AND user_id = OLD.user_id AND revoked_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER api_token_member_gone AFTER UPDATE OF removed_at, role OR DELETE ON app.workspace_member
  FOR EACH ROW EXECUTE FUNCTION app.api_token_member_gone();

-- Calls counted for the rate limits, a row per token or workspace a minute (UTC): 60 a minute per token, 600 per
-- workspace. Rows older than an hour are deleted.
CREATE TABLE app.api_call_count (
  kind   text NOT NULL CHECK (kind IN ('token', 'workspace')),
  id     text NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
  minute timestamptz NOT NULL CHECK (minute = date_trunc('minute', minute, 'UTC')),
  calls  integer NOT NULL CHECK (calls >= 1),
  PRIMARY KEY (kind, id, minute)
);
CREATE INDEX api_call_count_minute ON app.api_call_count (minute);
