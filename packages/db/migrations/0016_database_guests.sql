-- Guests on shared databases (M3 PR 6a; docs/design/m3-databases.md, "Sync"; decision 0052).
--
-- A guest with a share on a database, or on a page above it, receives the database whole: its properties, formula
-- definitions, views, rows and their values. The streams key all of it on the database's id, taken from the guest's
-- own guest_page rows, so a database costs a guest one PowerSync parameter result however many rows it has. A link
-- between two rows reaches a guest only when they can read both databases, through `guest_relation`.

-- 1. A guest row says what kind of page it is, so the streams can pick out the databases. The kind never changes
--    (migration 0015's page_kind_fixed), so it is copied once, whatever the writer sent.
ALTER TABLE app.guest_page ADD COLUMN kind text NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'database', 'row'));
UPDATE app.guest_page g SET kind = p.kind FROM app.page p WHERE p.id = g.page_id AND p.kind <> 'page';

CREATE FUNCTION app.guest_page_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.kind := (SELECT kind FROM app.page WHERE id = NEW.page_id);
  RETURN NEW;
END $$;
CREATE TRIGGER guest_page_kind BEFORE INSERT OR UPDATE OF kind, page_id ON app.guest_page FOR EACH ROW EXECUTE FUNCTION app.guest_page_kind();

-- A database's rows reach its guests with the database now, not one guest row each (packages/access, guest.ts).
DELETE FROM app.guest_page WHERE kind = 'row';
CREATE INDEX guest_page_databases ON app.guest_page (user_id) WHERE kind = 'database';

-- 2. The relation properties whose two databases a guest can read: links through them, and only them, reach the
--    guest. One row per guest per such property, so the streams filter links on a column of their own (decision
--    0044), and a guest's parameter results grow with relations, not with pairs of databases.
CREATE TABLE app.guest_relation (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  property_id  text NOT NULL REFERENCES app.database_property (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  CHECK (id = user_id || ':' || property_id)
);
CREATE INDEX guest_relation_user ON app.guest_relation (user_id);
CREATE INDEX guest_relation_property ON app.guest_relation (property_id);

-- Brings these guests' rows up to date: adds what is missing, removes what isn't wanted, and leaves the rest alone so
-- PowerSync replicates only the difference.
CREATE FUNCTION app.refresh_guest_relations(users text[]) RETURNS void LANGUAGE sql AS $$
  WITH want AS (
    SELECT g.user_id, p.id AS property_id, p.workspace_id
    FROM app.guest_page g
    JOIN app.database_property p ON p.database_id = g.page_id AND p.property->>'type' = 'relation'
    JOIN app.guest_page t ON t.user_id = g.user_id AND t.page_id = p.property->>'targetDatabaseId'
    WHERE g.user_id = ANY (users) AND g.kind = 'database'
  ), gone AS (
    DELETE FROM app.guest_relation r
    WHERE r.user_id = ANY (users) AND NOT EXISTS (SELECT 1 FROM want w WHERE w.user_id = r.user_id AND w.property_id = r.property_id)
  )
  INSERT INTO app.guest_relation (id, user_id, property_id, workspace_id)
  SELECT user_id || ':' || property_id, user_id, property_id, workspace_id FROM want
  ON CONFLICT (id) DO NOTHING;
$$;

-- A guest gaining or losing a database.
CREATE FUNCTION app.guest_page_relations() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.refresh_guest_relations(ARRAY(SELECT DISTINCT user_id FROM changed WHERE kind = 'database'));
  RETURN NULL;
END $$;
CREATE TRIGGER guest_page_relations_added AFTER INSERT ON app.guest_page REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION app.guest_page_relations();
CREATE TRIGGER guest_page_relations_removed AFTER DELETE ON app.guest_page REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION app.guest_page_relations();

-- A relation property made, or its target changed: for the guests of its database. One deleted for good takes its
-- rows by cascade.
CREATE FUNCTION app.relation_property_guests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.property->>'type' = 'relation' OR (TG_OP = 'UPDATE' AND OLD.property->>'type' = 'relation') THEN
    PERFORM app.refresh_guest_relations(ARRAY(SELECT user_id FROM app.guest_page WHERE page_id = NEW.database_id));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER relation_property_guests AFTER INSERT OR UPDATE OF property ON app.database_property
  FOR EACH ROW EXECUTE FUNCTION app.relation_property_guests();

SELECT app.refresh_guest_relations(ARRAY(SELECT DISTINCT user_id FROM app.guest_page WHERE kind = 'database'));

-- 3. A formula edit that lost (`property_conflicts`) reaches its author only while they can read its database's
--    definitions (formula semantics, section 12), so it carries the database's section like the other tables.
ALTER TABLE app.property_conflicts
  ADD COLUMN database_id   text REFERENCES app.page (id) ON DELETE CASCADE,
  ADD COLUMN scope         text CHECK (scope IN ('workspace', 'private')),
  ADD COLUMN owner_id      text,
  ADD COLUMN owner_removed boolean NOT NULL DEFAULT false;
UPDATE app.property_conflicts c SET database_id = p.database_id, scope = p.scope, owner_id = p.owner_id, owner_removed = p.owner_removed
  FROM app.database_property p WHERE p.id = c.property_id;
ALTER TABLE app.property_conflicts ALTER COLUMN database_id SET NOT NULL, ALTER COLUMN scope SET NOT NULL;
CREATE INDEX property_conflicts_database ON app.property_conflicts (database_id);

-- Its database is its property's, whatever the writer sent. Triggers run in name order: this one, then database_copy.
CREATE FUNCTION app.conflict_database() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.database_id := (SELECT database_id FROM app.database_property WHERE id = NEW.property_id);
  IF NEW.database_id IS NULL THEN
    RAISE EXCEPTION 'property % not found', NEW.property_id USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER conflict_database BEFORE INSERT OR UPDATE OF property_id, database_id ON app.property_conflicts
  FOR EACH ROW EXECUTE FUNCTION app.conflict_database();
CREATE TRIGGER database_copy BEFORE INSERT OR UPDATE OF database_id, workspace_id, scope, owner_id, owner_removed ON app.property_conflicts
  FOR EACH ROW EXECUTE FUNCTION app.database_copy();

CREATE OR REPLACE FUNCTION app.database_follow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE app.database_property SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.formula_definition SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.database_view SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.row_values SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.relation_edge SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.property_conflicts SET scope = NEW.scope WHERE database_id = NEW.id;
  RETURN NULL;
END $$;

ALTER PUBLICATION powersync ADD TABLE app.guest_relation;
GRANT SELECT ON app.guest_relation TO powersync_role;
