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

-- M2 PR 2: pages, shares, the derived guest table and the write ledger (docs/design/m2-sync.md).
-- scope is 'workspace' (scope_id = workspace_id) or 'private' (scope_id = owner_id).
CREATE TABLE page (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspace (id) ON DELETE CASCADE,
  scope        text NOT NULL CHECK (scope IN ('workspace', 'private')),
  scope_id     text NOT NULL,
  owner_id     text,
  parent_id    text REFERENCES page (id),
  title        text NOT NULL DEFAULT '',
  icon         text,
  sort_key     text NOT NULL,
  trashed_at   timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'private') = (owner_id IS NOT NULL)),
  CHECK (parent_id IS DISTINCT FROM id)
);
CREATE INDEX page_parent ON page (parent_id);
CREATE INDEX page_workspace ON page (workspace_id);

CREATE TABLE page_share (
  page_id text NOT NULL REFERENCES page (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  level   text NOT NULL CHECK (level IN ('view', 'edit')),
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX page_share_user ON page_share (user_id);

-- One row per page a guest can see, with what their sidebar needs. Written only by the write endpoint.
CREATE TABLE guest_page (
  id           text PRIMARY KEY,  -- user_id || ':' || page_id; PowerSync needs a text id
  user_id      text NOT NULL,
  page_id      text NOT NULL REFERENCES page (id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  level        text NOT NULL CHECK (level IN ('view', 'edit')),
  title        text NOT NULL,
  icon         text,
  parent_id    text,
  sort_key     text NOT NULL,
  trashed_at   timestamptz
);
CREATE INDEX guest_page_user ON guest_page (user_id);
CREATE INDEX guest_page_page ON guest_page (page_id);

-- A page and everything under it.
CREATE FUNCTION subtree(root text) RETURNS TABLE (id text) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE sub AS (
    SELECT p.id FROM page p WHERE p.id = root
    UNION ALL SELECT p.id FROM page p JOIN sub ON p.parent_id = sub.id)
  SELECT sub.id FROM sub
$$;

-- Idempotency ledger: a retry returns the committed result instead of applying twice.
CREATE TABLE write_ledger (
  user_id    text NOT NULL,
  install_id text NOT NULL,
  op_id      text NOT NULL,
  hash       text NOT NULL,
  status     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, install_id, op_id)
);

-- PowerSync replicates from a publication named "powersync", as a role that can replicate and read.
-- The ledger is never published. Local-only spike passwords; never reuse them.
CREATE PUBLICATION powersync FOR TABLE workspace, member, db_row, page, page_share, guest_page;
CREATE ROLE powersync_role WITH REPLICATION BYPASSRLS LOGIN PASSWORD 'ps-repl-local-only';
GRANT SELECT ON ALL TABLES IN SCHEMA public TO powersync_role;

-- PowerSync keeps its bucket storage in its own database, owned by its own user.
CREATE USER powersync_storage_user WITH PASSWORD 'ps-storage-local-only';
CREATE DATABASE powersync_storage OWNER powersync_storage_user;
