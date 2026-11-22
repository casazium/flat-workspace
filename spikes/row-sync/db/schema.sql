-- Spike B schema: the minimum needed to test permission-scoped row sync.
-- A user may read a row only if they are a member of the row's workspace.

CREATE TABLE workspace (
  id   text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE member (
  workspace_id text NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  user_id      text NOT NULL,
  role         text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'guest')),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE db_row (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  database_id  text NOT NULL,
  title        text NOT NULL,
  status       text NOT NULL CHECK (status IN ('todo', 'doing', 'done', 'blocked')),
  priority     integer NOT NULL CHECK (priority BETWEEN 0 AND 3),
  due_date     date,
  assignee     text,
  position     double precision NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX db_row_workspace ON db_row (workspace_id);
CREATE INDEX db_row_view ON db_row (database_id, due_date, position);
CREATE INDEX member_user ON member (user_id);

-- PowerSync replicates from a publication named "powersync", as a role that can replicate and read.
-- Local-only spike passwords; never reuse them.
CREATE PUBLICATION powersync FOR TABLE workspace, member, db_row;
CREATE ROLE powersync_role WITH REPLICATION BYPASSRLS LOGIN PASSWORD 'ps-repl-local-only';
GRANT SELECT ON ALL TABLES IN SCHEMA public TO powersync_role;

-- PowerSync keeps its bucket storage in its own database, owned by its own user.
CREATE USER powersync_storage_user WITH PASSWORD 'ps-storage-local-only';
CREATE DATABASE powersync_storage OWNER powersync_storage_user;
