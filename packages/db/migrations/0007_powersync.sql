-- What PowerSync replicates, and as whom (docs/design/m2-sync.md, "Rows"; M2 PR 9a). The streams are in
-- powersync/sync-config.yaml.
--
-- 1. A Private page stops syncing to its owner when they are removed, and comes back if they are invited back
--    (decision 6). The stream that carries Private pages is keyed on the user alone, one bucket each; checking the
--    membership there would cost a bucket per workspace, and a person may have 1,000 in all. So each Private page
--    carries `owner_removed`, kept from the owner's membership by a trigger, whoever writes the membership.
-- 2. PowerSync 1.29 replicates from a publication named "powersync", always. It lists the synced tables by name,
--    never FOR ALL TABLES, and never the auth schema (sessions and OAuth tokens). The publication may already exist:
--    the row-sync spike's Postgres makes one for its own tables in the development database.
-- 3. PowerSync connects as `powersync_role`, which may replicate and may read the synced tables, nothing else. Roles
--    belong to the cluster, not the database, so it is made once, without a login; a deployment gives it its login
--    and password (deploy/*/README.md). Development and CI already have it, with a local password, from the spike.

ALTER TABLE app.page ADD COLUMN owner_removed boolean NOT NULL DEFAULT false;
UPDATE app.page p SET owner_removed = true
  FROM app.workspace_member m
  WHERE p.scope = 'private' AND m.workspace_id = p.workspace_id AND m.user_id = p.owner_id AND m.removed_at IS NOT NULL;

CREATE FUNCTION app.private_owner_removed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE app.page SET owner_removed = (NEW.removed_at IS NOT NULL)
    WHERE scope = 'private' AND workspace_id = NEW.workspace_id AND owner_id = NEW.user_id
      AND owner_removed IS DISTINCT FROM (NEW.removed_at IS NOT NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER private_owner_removed AFTER INSERT OR UPDATE OF removed_at ON app.workspace_member
  FOR EACH ROW EXECUTE FUNCTION app.private_owner_removed();

-- A page that becomes Private, or changes owner, takes its owner's current standing.
CREATE FUNCTION app.page_owner_removed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.owner_removed := NEW.scope = 'private' AND EXISTS (
    SELECT 1 FROM app.workspace_member m
    WHERE m.workspace_id = NEW.workspace_id AND m.user_id = NEW.owner_id AND m.removed_at IS NOT NULL);
  RETURN NEW;
END $$;
CREATE TRIGGER page_owner_removed BEFORE INSERT OR UPDATE OF scope, owner_id, workspace_id, owner_removed ON app.page
  FOR EACH ROW EXECUTE FUNCTION app.page_owner_removed();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'powersync') THEN
    CREATE PUBLICATION powersync;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'powersync_role') THEN
    CREATE ROLE powersync_role WITH REPLICATION NOLOGIN;
  END IF;
END $$;

ALTER PUBLICATION powersync ADD TABLE app.workspace, app.workspace_member, app.profile, app.member, app.page, app.page_share, app.guest_page;

GRANT USAGE ON SCHEMA app TO powersync_role;
GRANT SELECT ON app.workspace, app.workspace_member, app.profile, app.member, app.page, app.page_share, app.guest_page TO powersync_role;
