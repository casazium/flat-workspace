-- Favorites (M1b PR 1; docs/design/m1b-workspace.md, "Favorites"; decision 0072).

-- A page a person keeps at the top of their own sidebar. Its id is both of them, so a page starred twice, or on two
-- devices, is one row. Synced to its person alone; nobody else sees it.
CREATE TABLE app.favorite (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  page_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  -- Byte order, as for pages; two with one key are in the order of their pages' ids.
  sort_key     text COLLATE "C" NOT NULL CHECK (length(sort_key) BETWEEN 1 AND 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, page_id),
  CHECK (id = user_id || ':' || page_id)
);
CREATE INDEX favorite_page ON app.favorite (page_id, user_id);
CREATE INDEX favorite_workspace ON app.favorite (workspace_id, user_id);

-- Losing a page takes its star, in the same transaction, wherever it takes notifications: migration 0022's functions,
-- whose triggers already watch every change that can take a page from someone.
CREATE OR REPLACE FUNCTION app.notification_member_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n WHERE n.workspace_id = OLD.workspace_id AND n.user_id = OLD.user_id AND NOT app.sees_page(n.user_id, n.page_id);
  DELETE FROM app.favorite f WHERE f.workspace_id = OLD.workspace_id AND f.user_id = OLD.user_id AND NOT app.sees_page(f.user_id, f.page_id);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION app.notification_share_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n USING app.page p
    WHERE p.id = n.page_id AND n.user_id = OLD.user_id AND (p.id = OLD.page_id OR (p.kind = 'row' AND p.parent_id = OLD.page_id)) AND NOT app.sees_page(n.user_id, n.page_id);
  DELETE FROM app.favorite f USING app.page p
    WHERE p.id = f.page_id AND f.user_id = OLD.user_id AND (p.id = OLD.page_id OR (p.kind = 'row' AND p.parent_id = OLD.page_id)) AND NOT app.sees_page(f.user_id, f.page_id);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION app.notification_page_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n WHERE n.page_id = NEW.id AND NOT app.sees_page(n.user_id, n.page_id);
  DELETE FROM app.favorite f WHERE f.page_id = NEW.id AND NOT app.sees_page(f.user_id, f.page_id);
  RETURN NULL;
END $$;

ALTER PUBLICATION powersync ADD TABLE app.favorite;
GRANT SELECT ON app.favorite TO powersync_role;
