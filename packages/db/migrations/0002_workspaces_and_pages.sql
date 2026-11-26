-- Workspaces and the page tree (proposal v3, "Data model and sync"): a page row holds title, icon, parent and order;
-- its body is created when the page is first opened. M2 syncs these rows; M1 reads them through apps/server.
CREATE SCHEMA app;

CREATE TABLE app.workspace (
  id         text PRIMARY KEY CHECK (id ~ '^\S{1,200}$'),
  name       text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.page (
  id           text PRIMARY KEY CHECK (id ~ '^\S{1,200}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  parent_id    text REFERENCES app.page (id) ON DELETE CASCADE CHECK (parent_id <> id),
  title        text NOT NULL DEFAULT '' CHECK (length(title) <= 2000),
  icon         text CHECK (icon IS NULL OR length(icon) BETWEEN 1 AND 64),
  -- Order among siblings: a string that sorts between its neighbours, so a move rewrites one row.
  sort_key     text NOT NULL CHECK (length(sort_key) BETWEEN 1 AND 200),
  trashed_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX page_tree ON app.page (workspace_id, parent_id, sort_key);

-- A body belongs to a page. Deleting the page row (not trashing it) deletes its body and history.
ALTER TABLE page_bodies.page_body
  ADD CONSTRAINT page_body_page FOREIGN KEY (page_id) REFERENCES app.page (id) ON DELETE CASCADE;
