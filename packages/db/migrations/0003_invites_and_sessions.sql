-- M1's temporary invite sign-in (docs/design/m1-editor.md, PR 4). M2's accounts replace these three tables.
-- A member is a person in one workspace (M2 brings accounts that span workspaces). Secrets are never stored: invites and sessions keep the SHA-256 of a random 32-byte secret.
CREATE TABLE app.member (
  id           text PRIMARY KEY CHECK (id ~ '^\S{1,200}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 100),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.invite (
  id           text PRIMARY KEY CHECK (id ~ '^\S{1,200}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  secret_hash  text NOT NULL UNIQUE CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  max_uses     integer CHECK (max_uses IS NULL OR max_uses > 0),
  uses         integer NOT NULL DEFAULT 0 CHECK (uses >= 0),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.session (
  secret_hash  text PRIMARY KEY CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  member_id    text NOT NULL REFERENCES app.member (id) ON DELETE CASCADE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_member ON app.session (member_id);
