-- M1's members, kept so mentions of them in page bodies still show a name (docs/design/m2-sync.md, "Accounts and
-- tokens"; M2 PR 13b). M1 members had no account, so none was migrated: partners were invited again. Mentions store
-- the member's id, and no page body is rewritten, so this table keeps each id's workspace and name. An operator may
-- link one to the account its person now has (`admin link-legacy`); devices then show that account's name.
--
-- M1's sign-in is gone (PR 13a), so app.member gains no rows and one copy is enough. app.member and app.session are
-- dropped in PR 13c, after the sync config stops reading app.member (this PR).
CREATE TABLE app.legacy_member (
  id           text PRIMARY KEY CHECK (id ~ '^\S{1,200}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 100),
  -- The account this person has now, if an operator linked one. Deleting the account unlinks it.
  account_id   text REFERENCES auth."user" (id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX legacy_member_workspace ON app.legacy_member (workspace_id);

INSERT INTO app.legacy_member (id, workspace_id, name, created_at)
  SELECT id, workspace_id, name, created_at FROM app.member;

ALTER PUBLICATION powersync ADD TABLE app.legacy_member;
GRANT SELECT ON app.legacy_member TO powersync_role;
