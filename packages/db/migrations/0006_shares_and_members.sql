-- Shares and memberships written through the upload endpoint (docs/design/m2-sync.md, "Writes"; M2 PR 8b).
--
-- 1. PowerSync names every row by one text `id`, and the client uploads changes by it. Shares and memberships get one,
--    `user_id:page_id` and `user_id:workspace_id`, as the guest table's rows have. User ids never hold a colon, so
--    the part before the first colon is always the user. A trigger keeps the id, so no writer has to remember it.
-- 2. Read-only links (decision 8): the table arrives now because a removal revokes the person's links, or hands those
--    an owner or admin keeps to them. Only a SHA-256 of the token is stored. Making and opening links is PR 12.
-- 3. The workspace's switch for links, which owners and admins turn off and on (PR 12).

CREATE FUNCTION app.row_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'page_share' THEN
    NEW.id := NEW.user_id || ':' || NEW.page_id;
  ELSE
    NEW.id := NEW.user_id || ':' || NEW.workspace_id;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE app.page_share ADD COLUMN id text;
UPDATE app.page_share SET id = user_id || ':' || page_id;
ALTER TABLE app.page_share
  ALTER COLUMN id SET NOT NULL,
  ADD CONSTRAINT page_share_id CHECK (id = user_id || ':' || page_id),
  ADD CONSTRAINT page_share_id_key UNIQUE (id);
CREATE TRIGGER page_share_id BEFORE INSERT OR UPDATE OF id, user_id, page_id ON app.page_share
  FOR EACH ROW EXECUTE FUNCTION app.row_id();

ALTER TABLE app.workspace_member ADD COLUMN id text;
UPDATE app.workspace_member SET id = user_id || ':' || workspace_id;
ALTER TABLE app.workspace_member
  ALTER COLUMN id SET NOT NULL,
  ADD CONSTRAINT workspace_member_id CHECK (id = user_id || ':' || workspace_id),
  ADD CONSTRAINT workspace_member_id_key UNIQUE (id);
CREATE TRIGGER workspace_member_id BEFORE INSERT OR UPDATE OF id, user_id, workspace_id ON app.workspace_member
  FOR EACH ROW EXECUTE FUNCTION app.row_id();

CREATE TABLE app.page_link (
  id           text PRIMARY KEY,
  page_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  -- Who answers for the link: its maker, or the owner or admin who kept it when its maker left.
  created_by   text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);
CREATE INDEX page_link_page ON app.page_link (page_id);
CREATE INDEX page_link_creator ON app.page_link (workspace_id, created_by) WHERE revoked_at IS NULL;

ALTER TABLE app.workspace ADD COLUMN links_enabled boolean NOT NULL DEFAULT true;
