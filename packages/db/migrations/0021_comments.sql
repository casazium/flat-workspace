-- Comments (M5 PR 1; docs/design/m5-comments.md, "Comments: storage"; decision 0065).
--
-- A thread is anchored to a block of a page and, for a range of text, two Yjs relative positions in it; its comments are
-- rows of their own. Neither is in the page body, so comments never enter a page's history. Like a database's tables
-- (migration 0015), both carry their page's workspace, section and owner, copied by triggers whatever the writer sent,
-- so the sync streams filter on their own columns. Guests reach comments through copies keyed by guest (as their pages
-- come from guest_page), kept here by triggers, so a guest isn't stopped at 1,000 pages by a query per page.

-- Share levels gain `comment`: read and comment, but not edit.
ALTER TABLE app.page_share DROP CONSTRAINT page_share_level_check;
ALTER TABLE app.page_share ADD CONSTRAINT page_share_level_check CHECK (level IN ('view', 'comment', 'edit'));
ALTER TABLE app.guest_page DROP CONSTRAINT guest_page_level_check;
ALTER TABLE app.guest_page ADD CONSTRAINT guest_page_level_check CHECK (level IN ('view', 'comment', 'edit'));

CREATE TABLE app.comment_thread (
  id            text PRIMARY KEY CHECK (length(trim(id)) > 0 AND length(id) <= 64),
  page_id       text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id      text,
  owner_removed boolean NOT NULL DEFAULT false,
  -- The block the thread is on, and the range in it as encoded Yjs relative positions; none for the whole block.
  block_id      text NOT NULL CHECK (length(trim(block_id)) > 0 AND length(block_id) <= 64),
  anchor_start  text CHECK (length(anchor_start) <= 1024),
  anchor_end    text CHECK (length(anchor_end) <= 1024),
  -- What the commented text said, for when it's gone.
  quote         text NOT NULL DEFAULT '' CHECK (length(quote) <= 500),
  resolved_at   timestamptz,
  resolved_by   text REFERENCES auth."user" (id) ON DELETE SET NULL,
  created_by    text REFERENCES auth."user" (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((anchor_start IS NULL) = (anchor_end IS NULL)),
  CHECK (resolved_at IS NOT NULL OR resolved_by IS NULL)
);
CREATE INDEX comment_thread_page ON app.comment_thread (page_id);
CREATE INDEX comment_thread_workspace ON app.comment_thread (workspace_id);

CREATE TABLE app.comment (
  id            text PRIMARY KEY CHECK (length(trim(id)) > 0 AND length(id) <= 64),
  thread_id     text NOT NULL REFERENCES app.comment_thread (id) ON DELETE CASCADE,
  page_id       text NOT NULL,
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id      text,
  owner_removed boolean NOT NULL DEFAULT false,
  author_id     text REFERENCES auth."user" (id) ON DELETE SET NULL,
  -- Our comment schema's JSON (packages/editor, commentSchema), checked by the server before it's written.
  body          jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object' AND octet_length(body::text) <= 200000),
  edited_at     timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX comment_thread_order ON app.comment (thread_id, created_at);
CREATE INDEX comment_page ON app.comment (page_id);
CREATE INDEX comment_workspace ON app.comment (workspace_id);

-- A thread takes its page's workspace, section and owner; a comment takes its thread's page and the same.
CREATE FUNCTION app.comment_thread_copy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p app.page%ROWTYPE;
BEGIN
  SELECT * INTO p FROM app.page WHERE id = NEW.page_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'page % not found', NEW.page_id USING ERRCODE = '23503';
  END IF;
  NEW.workspace_id := p.workspace_id;
  NEW.scope := p.scope;
  NEW.owner_id := p.owner_id;
  NEW.owner_removed := p.owner_removed;
  RETURN NEW;
END $$;
CREATE TRIGGER comment_thread_copy BEFORE INSERT OR UPDATE OF page_id, workspace_id, scope, owner_id, owner_removed ON app.comment_thread
  FOR EACH ROW EXECUTE FUNCTION app.comment_thread_copy();

CREATE FUNCTION app.comment_copy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t app.comment_thread%ROWTYPE;
BEGIN
  SELECT * INTO t FROM app.comment_thread WHERE id = NEW.thread_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'thread % not found', NEW.thread_id USING ERRCODE = '23503';
  END IF;
  NEW.page_id := t.page_id;
  NEW.workspace_id := t.workspace_id;
  NEW.scope := t.scope;
  NEW.owner_id := t.owner_id;
  NEW.owner_removed := t.owner_removed;
  RETURN NEW;
END $$;
CREATE TRIGGER comment_copy BEFORE INSERT OR UPDATE OF thread_id, page_id, workspace_id, scope, owner_id, owner_removed ON app.comment
  FOR EACH ROW EXECUTE FUNCTION app.comment_copy();

-- A page that moves between sections, changes owner, or whose owner leaves, takes its threads and comments with it.
CREATE FUNCTION app.comment_follow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE app.comment_thread SET scope = NEW.scope WHERE page_id = NEW.id;
  UPDATE app.comment SET scope = NEW.scope WHERE page_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER comment_follow AFTER UPDATE OF workspace_id, scope, owner_id, owner_removed ON app.page
  FOR EACH ROW WHEN ((OLD.workspace_id, OLD.scope, OLD.owner_id, OLD.owner_removed) IS DISTINCT FROM (NEW.workspace_id, NEW.scope, NEW.owner_id, NEW.owner_removed))
  EXECUTE FUNCTION app.comment_follow();

-- Guests' copies: one row per guest who can see the page, with the columns their device needs. The id is
-- `user_id:thread_id` (or comment id), as PowerSync needs one. A copy goes when its guest row goes (the page is no
-- longer shared with them) or its thread or comment does.
CREATE TABLE app.guest_comment_thread (
  id           text PRIMARY KEY,
  user_id      text NOT NULL,
  page_id      text NOT NULL,
  thread_id    text NOT NULL REFERENCES app.comment_thread (id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  block_id     text NOT NULL,
  anchor_start text,
  anchor_end   text,
  quote        text NOT NULL,
  resolved_at  timestamptz,
  resolved_by  text,
  created_by   text,
  created_at   timestamptz NOT NULL,
  CHECK (id = user_id || ':' || thread_id),
  FOREIGN KEY (user_id, page_id) REFERENCES app.guest_page (user_id, page_id) ON DELETE CASCADE
);
CREATE INDEX guest_comment_thread_user ON app.guest_comment_thread (user_id);
CREATE INDEX guest_comment_thread_page ON app.guest_comment_thread (user_id, page_id);
CREATE INDEX guest_comment_thread_thread ON app.guest_comment_thread (thread_id);

CREATE TABLE app.guest_comment (
  id           text PRIMARY KEY,
  user_id      text NOT NULL,
  page_id      text NOT NULL,
  comment_id   text NOT NULL REFERENCES app.comment (id) ON DELETE CASCADE,
  thread_id    text NOT NULL,
  workspace_id text NOT NULL,
  author_id    text,
  body         jsonb NOT NULL,
  edited_at    timestamptz,
  created_at   timestamptz NOT NULL,
  CHECK (id = user_id || ':' || comment_id),
  FOREIGN KEY (user_id, page_id) REFERENCES app.guest_page (user_id, page_id) ON DELETE CASCADE
);
CREATE INDEX guest_comment_user ON app.guest_comment (user_id);
CREATE INDEX guest_comment_page ON app.guest_comment (user_id, page_id);
CREATE INDEX guest_comment_comment ON app.guest_comment (comment_id);

-- Write a thread's copies for every guest who can see its page (`only_user`: just that guest's).
CREATE FUNCTION app.copy_thread_to_guests(t app.comment_thread, only_user text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO app.guest_comment_thread (id, user_id, page_id, thread_id, workspace_id, block_id, anchor_start, anchor_end, quote, resolved_at, resolved_by, created_by, created_at)
  SELECT g.user_id || ':' || t.id, g.user_id, t.page_id, t.id, t.workspace_id, t.block_id, t.anchor_start, t.anchor_end, t.quote, t.resolved_at, t.resolved_by, t.created_by, t.created_at
    FROM app.guest_page g WHERE g.page_id = t.page_id AND (only_user IS NULL OR g.user_id = only_user)
  ON CONFLICT (id) DO UPDATE SET page_id = EXCLUDED.page_id, workspace_id = EXCLUDED.workspace_id, block_id = EXCLUDED.block_id,
    anchor_start = EXCLUDED.anchor_start, anchor_end = EXCLUDED.anchor_end, quote = EXCLUDED.quote, resolved_at = EXCLUDED.resolved_at,
    resolved_by = EXCLUDED.resolved_by, created_by = EXCLUDED.created_by, created_at = EXCLUDED.created_at;
$$;

CREATE FUNCTION app.copy_comment_to_guests(c app.comment, only_user text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO app.guest_comment (id, user_id, page_id, comment_id, thread_id, workspace_id, author_id, body, edited_at, created_at)
  SELECT g.user_id || ':' || c.id, g.user_id, c.page_id, c.id, c.thread_id, c.workspace_id, c.author_id, c.body, c.edited_at, c.created_at
    FROM app.guest_page g WHERE g.page_id = c.page_id AND (only_user IS NULL OR g.user_id = only_user)
  ON CONFLICT (id) DO UPDATE SET page_id = EXCLUDED.page_id, workspace_id = EXCLUDED.workspace_id, author_id = EXCLUDED.author_id,
    body = EXCLUDED.body, edited_at = EXCLUDED.edited_at, created_at = EXCLUDED.created_at;
$$;

CREATE FUNCTION app.comment_thread_guests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.copy_thread_to_guests(NEW, NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER comment_thread_guests AFTER INSERT OR UPDATE ON app.comment_thread FOR EACH ROW EXECUTE FUNCTION app.comment_thread_guests();

CREATE FUNCTION app.comment_guests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.copy_comment_to_guests(NEW, NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER comment_guests AFTER INSERT OR UPDATE ON app.comment FOR EACH ROW EXECUTE FUNCTION app.comment_guests();

-- A page newly shared with a guest brings its threads and comments to them; unsharing removes them (the foreign keys).
CREATE FUNCTION app.guest_page_comments() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.copy_thread_to_guests(t, NEW.user_id) FROM app.comment_thread t WHERE t.page_id = NEW.page_id;
  PERFORM app.copy_comment_to_guests(c, NEW.user_id) FROM app.comment c WHERE c.page_id = NEW.page_id;
  RETURN NULL;
END $$;
CREATE TRIGGER guest_page_comments AFTER INSERT ON app.guest_page FOR EACH ROW EXECUTE FUNCTION app.guest_page_comments();

ALTER PUBLICATION powersync ADD TABLE app.comment_thread, app.comment, app.guest_comment_thread, app.guest_comment;
GRANT SELECT ON app.comment_thread, app.comment, app.guest_comment_thread, app.guest_comment TO powersync_role;
