-- Memberships carry their person's name (decision 0044, found with migration 0013).
--
-- The member and guest streams reached people's names through a join of app.profile on app.workspace_member, and
-- PowerSync counts a join's rows one parameter result each: a workspace of more than about 1,000 members cost more
-- than the 1,000 results a person may have, and everyone in it synced nothing at all (PSYNC_S2305). With the name on
-- the membership, the streams read names from memberships, filtered on the workspace like their other queries, into
-- the devices' `profile` table, so the app reads names as before.
--
-- Triggers keep the copy, so no writer sets it: a membership takes its person's name when written, and a profile's
-- name is copied to all its memberships whenever the profile is written, even unchanged. That last part matters:
-- compaction (apps/server/src/compaction.ts) rewrites a synced profile by setting its name to itself, and the copy
-- must be rewritten with it to reach the workspaces' buckets.

ALTER TABLE app.workspace_member ADD COLUMN name text;
UPDATE app.workspace_member m SET name = p.name FROM app.profile p WHERE p.user_id = m.user_id;

CREATE FUNCTION app.member_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.name := (SELECT name FROM app.profile WHERE user_id = NEW.user_id);
  RETURN NEW;
END $$;
CREATE TRIGGER member_name BEFORE INSERT OR UPDATE OF user_id, name ON app.workspace_member
  FOR EACH ROW EXECUTE FUNCTION app.member_name();

CREATE FUNCTION app.profile_member_names() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.user_id <> NEW.user_id) THEN
    UPDATE app.workspace_member SET name = NULL WHERE user_id = OLD.user_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE app.workspace_member SET name = NEW.name WHERE user_id = NEW.user_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER profile_member_names AFTER INSERT OR UPDATE OF name, user_id OR DELETE ON app.profile
  FOR EACH ROW EXECUTE FUNCTION app.profile_member_names();
