-- Mentions and the inbox (M5 PR 2; docs/design/m5-comments.md, "Mentions in page bodies", "Notifications"; decision 0066).

-- Who sent each update to a page's body, from their verified connection; null for the server's own edits. Not a foreign
-- key: a body outlives accounts, and an update must never fail to be stored because of one.
ALTER TABLE page_bodies.page_update ADD COLUMN author_id text;

-- Who wrote a Yjs client's items on a page: `user_id` sent every item of `client_id` from `from_clock` until the next
-- row for that client. Written in the same transaction as the update that carried them.
CREATE TABLE page_bodies.page_author (
  page_id    text NOT NULL REFERENCES page_bodies.page_body (page_id) ON DELETE CASCADE,
  client_id  bigint NOT NULL CHECK (client_id >= 0),
  from_clock bigint NOT NULL CHECK (from_clock >= 0),
  user_id    text NOT NULL,
  PRIMARY KEY (page_id, client_id, from_clock)
);

-- The people mentioned in a page's body when the page service last looked, by the mention's Yjs item. `author_id` is
-- null where who wrote it isn't known (bodies from before this migration). Never synced.
CREATE TABLE app.page_mention (
  page_id   text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  client_id bigint NOT NULL,
  clock     bigint NOT NULL,
  block_id  text,
  user_id   text NOT NULL,
  author_id text,
  PRIMARY KEY (page_id, client_id, clock)
);

-- One row per person told about one event. Their own bucket syncs it, so it holds only what they may read: losing the
-- page deletes it (below), and so does deleting the comment it quotes.
CREATE TABLE app.notification (
  id           text PRIMARY KEY DEFAULT gen_random_uuid()::text CHECK (length(trim(id)) > 0 AND length(id) <= 64),
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  page_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('mention', 'comment_mention', 'reply', 'new_thread')),
  thread_id    text REFERENCES app.comment_thread (id) ON DELETE CASCADE,
  comment_id   text REFERENCES app.comment (id) ON DELETE CASCADE,
  block_id     text,
  actor_id     text REFERENCES auth."user" (id) ON DELETE SET NULL,
  excerpt      text NOT NULL DEFAULT '' CHECK (length(excerpt) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  read_at      timestamptz,
  -- A mention in the page's text points at its block; the others at a comment in a thread.
  CHECK ((kind = 'mention') = (thread_id IS NULL)),
  CHECK ((thread_id IS NULL) = (comment_id IS NULL)),
  -- One notification per person per comment.
  UNIQUE (user_id, comment_id)
);
CREATE INDEX notification_user ON app.notification (user_id, created_at);
CREATE INDEX notification_page ON app.notification (page_id, user_id);
CREATE INDEX notification_workspace ON app.notification (workspace_id, user_id);
CREATE INDEX notification_thread ON app.notification (thread_id);
CREATE INDEX notification_comment ON app.notification (comment_id);
CREATE INDEX notification_created ON app.notification (created_at);

-- Whether a person can still see a page, only to clean up after a change of access: `packages/access` decides who is
-- told, and a test holds the two equal. A guest's shared pages are their guest_page rows, and a shared database's rows
-- come with it (migration 0016).
CREATE FUNCTION app.sees_page(who text, page text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.page p JOIN app.workspace_member m ON m.workspace_id = p.workspace_id AND m.user_id = who AND m.removed_at IS NULL
    WHERE p.id = page AND (
      (m.role <> 'guest' AND (p.scope = 'workspace' OR p.owner_id = who))
      OR (m.role = 'guest' AND p.scope = 'workspace' AND EXISTS (
        SELECT 1 FROM app.guest_page g WHERE g.user_id = who AND (g.page_id = p.id OR (p.kind = 'row' AND g.page_id = p.parent_id))
      ))
    )
  )
$$;

-- Losing a page takes its notifications, in the same transaction as the change. The triggers wait for the end of the
-- transaction, because a change of role and the guest rows that go with it are written one after the other.
CREATE FUNCTION app.notification_member_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n WHERE n.workspace_id = OLD.workspace_id AND n.user_id = OLD.user_id AND NOT app.sees_page(n.user_id, n.page_id);
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER notification_member_changed AFTER UPDATE OF role, removed_at ON app.workspace_member
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((OLD.role, OLD.removed_at) IS DISTINCT FROM (NEW.role, NEW.removed_at))
  EXECUTE FUNCTION app.notification_member_gone();
CREATE CONSTRAINT TRIGGER notification_member_gone AFTER DELETE ON app.workspace_member
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.notification_member_gone();

CREATE FUNCTION app.notification_share_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n USING app.page p
    WHERE p.id = n.page_id AND n.user_id = OLD.user_id AND (p.id = OLD.page_id OR (p.kind = 'row' AND p.parent_id = OLD.page_id)) AND NOT app.sees_page(n.user_id, n.page_id);
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER notification_share_gone AFTER DELETE ON app.guest_page
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.notification_share_gone();

CREATE FUNCTION app.notification_page_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n WHERE n.page_id = NEW.id AND NOT app.sees_page(n.user_id, n.page_id);
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER notification_page_moved AFTER UPDATE OF scope, owner_id, workspace_id, parent_id ON app.page
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.scope, OLD.owner_id, OLD.workspace_id, OLD.parent_id) IS DISTINCT FROM (NEW.scope, NEW.owner_id, NEW.workspace_id, NEW.parent_id))
  EXECUTE FUNCTION app.notification_page_moved();

ALTER PUBLICATION powersync ADD TABLE app.notification;
GRANT SELECT ON app.notification TO powersync_role;
