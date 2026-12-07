-- M2's page writes (docs/design/m2-sync.md, "Who can see what" and "Writes"; M2 PR 8a).
--
-- 1. Pages gain their section: `scope` is 'workspace' or 'private'; a Private page names its `owner_id`, copied from
--    the root of its Private subtree to every page under it. `scope_id` is the key sync scopes by: the workspace for
--    workspace pages, the owner for Private ones. It is a plain column kept by a trigger, rather than a generated
--    one, so logical replication carries it. `created_by` is set by the server from the session, never by the client; pages
--    from M1 have none and so can't be moved into Private.
-- 2. Shares, and the guest table derived from them (packages/access, guest.ts), written in the same transaction as
--    any change that affects it.
-- 3. The write ledger: one row per operation a user's device uploaded, so a retried upload returns the first result
--    instead of applying twice.

ALTER TABLE app.page
  ADD COLUMN scope      text NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'private')),
  ADD COLUMN owner_id   text REFERENCES auth."user" (id) ON DELETE CASCADE,
  ADD COLUMN scope_id   text,
  ADD COLUMN created_by text REFERENCES auth."user" (id) ON DELETE SET NULL;
UPDATE app.page SET scope_id = workspace_id;
ALTER TABLE app.page
  ALTER COLUMN scope_id SET NOT NULL,
  ADD CONSTRAINT page_owner CHECK ((scope = 'private') = (owner_id IS NOT NULL)),
  ADD CONSTRAINT page_scope_id CHECK (scope_id = COALESCE(owner_id, workspace_id));
CREATE INDEX page_scope ON app.page (scope_id);

-- scope_id follows the other two columns, so no writer has to remember it.
CREATE FUNCTION app.page_scope_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.scope_id := COALESCE(NEW.owner_id, NEW.workspace_id);
  RETURN NEW;
END $$;
CREATE TRIGGER page_scope_id BEFORE INSERT OR UPDATE OF scope, owner_id, workspace_id, scope_id ON app.page
  FOR EACH ROW EXECUTE FUNCTION app.page_scope_id();

-- A share of a page, and everything under it, with one person.
CREATE TABLE app.page_share (
  page_id    text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  user_id    text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  level      text NOT NULL CHECK (level IN ('view', 'edit')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX page_share_user ON app.page_share (user_id);

-- One row per page a guest can see, with what their sidebar needs. The id is `user_id:page_id`, as PowerSync needs one.
CREATE TABLE app.guest_page (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  page_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  level        text NOT NULL CHECK (level IN ('view', 'edit')),
  title        text NOT NULL,
  icon         text,
  parent_id    text,
  sort_key     text NOT NULL,
  trashed_at   timestamptz,
  CHECK (id = user_id || ':' || page_id),
  UNIQUE (user_id, page_id)
);
CREATE INDEX guest_page_page ON app.guest_page (page_id);
CREATE INDEX guest_page_workspace ON app.guest_page (workspace_id, user_id);

-- The write ledger. `status` is the operation's result; `pending` only inside the transaction that claims it. Rows
-- older than LEDGER_DAYS are deleted (apps/server, upload/ledger.ts); nothing older than 30 days is applied.
CREATE TABLE app.write_ledger (
  user_id    text NOT NULL,
  install_id text NOT NULL,
  op_id      text NOT NULL,
  hash       text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  status     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, install_id, op_id)
);
CREATE INDEX write_ledger_age ON app.write_ledger (created_at);
