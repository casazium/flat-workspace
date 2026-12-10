-- M3's databases (docs/design/m3-databases.md, "Storage"; decision 0046; M3 PR 2).
--
-- 1. A page is a page, a database or a row (`kind`), fixed when it is made. A row's parent is its database.
-- 2. A database's properties, formula sources, views and rows (their cells), and the links between rows through
--    relation properties, each in its own table. Every one carries its database's workspace, section and owner, kept
--    by triggers from the database's page whoever writes it, so the streams filter each table on its own columns,
--    never through a join (decision 0044).
-- 3. Formula sources that lost a revision race, kept for their author (formula-write-contract.md §5).
-- 4. The ledger records the revision a formula write produced, so a later write naming it in `afterOpId` can
--    continue the chain.

ALTER TABLE app.page ADD COLUMN kind text NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'database', 'row'));

CREATE FUNCTION app.page_kind_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'a page''s kind is fixed when it is made' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER page_kind_fixed BEFORE UPDATE OF kind ON app.page FOR EACH ROW EXECUTE FUNCTION app.page_kind_fixed();

-- The columns every database table copies from its database's page.
CREATE TABLE app.database_property (
  id            text PRIMARY KEY,
  database_id   text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id      text,
  owner_removed boolean NOT NULL DEFAULT false,
  position      text NOT NULL,
  -- packages/schema's Property, checked by the server.
  property      jsonb NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX database_property_database ON app.database_property (database_id);
CREATE INDEX database_property_workspace ON app.database_property (workspace_id);

-- One per formula property, its id the property's. `rev` is assigned only by the server, from 0.
CREATE TABLE app.formula_definition (
  id               text PRIMARY KEY REFERENCES app.database_property (id) ON DELETE CASCADE,
  database_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id     text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope            text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id         text,
  owner_removed    boolean NOT NULL DEFAULT false,
  language_version integer NOT NULL DEFAULT 1 CHECK (language_version > 0),
  source           text NOT NULL DEFAULT '',
  rev              integer NOT NULL DEFAULT 0 CHECK (rev >= 0),
  disabled         boolean NOT NULL DEFAULT false,
  updated_by       text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX formula_definition_database ON app.formula_definition (database_id);
CREATE INDEX formula_definition_workspace ON app.formula_definition (workspace_id);

CREATE TABLE app.database_view (
  id            text PRIMARY KEY,
  database_id   text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id      text,
  owner_removed boolean NOT NULL DEFAULT false,
  position      text NOT NULL,
  -- packages/schema's View, checked by the server.
  view          jsonb NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX database_view_database ON app.database_view (database_id);
CREATE INDEX database_view_workspace ON app.database_view (workspace_id);

-- One per row: its id is the row's page. `cells` is keyed by property id; `unconverted` keeps the values a type change
-- couldn't convert, until the type changes back or someone clears them.
CREATE TABLE app.row_values (
  id            text PRIMARY KEY REFERENCES app.page (id) ON DELETE CASCADE,
  database_id   text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id      text,
  owner_removed boolean NOT NULL DEFAULT false,
  cells         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(cells) = 'object'),
  unconverted   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(unconverted) = 'object'),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX row_values_database ON app.row_values (database_id);
CREATE INDEX row_values_workspace ON app.row_values (workspace_id);

-- A link from one row to another through a relation property. A two-way relation's mirror is another edge, written
-- by the server in the same transaction. `database_id` is the source row's database.
CREATE TABLE app.relation_edge (
  id            text PRIMARY KEY,
  database_id   text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('workspace', 'private')),
  owner_id      text,
  owner_removed boolean NOT NULL DEFAULT false,
  property_id   text NOT NULL REFERENCES app.database_property (id) ON DELETE CASCADE,
  from_row      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  to_row        text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (property_id, from_row, to_row)
);
CREATE INDEX relation_edge_database ON app.relation_edge (database_id);
CREATE INDEX relation_edge_workspace ON app.relation_edge (workspace_id);
CREATE INDEX relation_edge_to ON app.relation_edge (to_row);

-- A row of any of these tables takes its database's workspace, section and owner, whatever the writer supplied, and
-- is refused unless the database is a database.
CREATE FUNCTION app.database_copy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  db app.page%ROWTYPE;
BEGIN
  SELECT * INTO db FROM app.page WHERE id = NEW.database_id;
  IF NOT FOUND OR db.kind <> 'database' THEN
    RAISE EXCEPTION 'database % not found', NEW.database_id USING ERRCODE = '23503';
  END IF;
  NEW.workspace_id := db.workspace_id;
  NEW.scope := db.scope;
  NEW.owner_id := db.owner_id;
  NEW.owner_removed := db.owner_removed;
  RETURN NEW;
END $$;
CREATE TRIGGER database_copy BEFORE INSERT OR UPDATE OF database_id, workspace_id, scope, owner_id, owner_removed ON app.database_property
  FOR EACH ROW EXECUTE FUNCTION app.database_copy();
CREATE TRIGGER database_copy BEFORE INSERT OR UPDATE OF database_id, workspace_id, scope, owner_id, owner_removed ON app.formula_definition
  FOR EACH ROW EXECUTE FUNCTION app.database_copy();
CREATE TRIGGER database_copy BEFORE INSERT OR UPDATE OF database_id, workspace_id, scope, owner_id, owner_removed ON app.database_view
  FOR EACH ROW EXECUTE FUNCTION app.database_copy();
CREATE TRIGGER database_copy BEFORE INSERT OR UPDATE OF database_id, workspace_id, scope, owner_id, owner_removed ON app.row_values
  FOR EACH ROW EXECUTE FUNCTION app.database_copy();
CREATE TRIGGER database_copy BEFORE INSERT OR UPDATE OF database_id, workspace_id, scope, owner_id, owner_removed ON app.relation_edge
  FOR EACH ROW EXECUTE FUNCTION app.database_copy();

-- A row's values belong to a row of that database; an edge joins rows, the first of them in the edge's database.
CREATE FUNCTION app.row_values_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.page WHERE id = NEW.id AND kind = 'row' AND parent_id = NEW.database_id) THEN
    RAISE EXCEPTION 'row % isn''t a row of database %', NEW.id, NEW.database_id USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER row_values_row BEFORE INSERT OR UPDATE OF id, database_id ON app.row_values FOR EACH ROW EXECUTE FUNCTION app.row_values_row();

CREATE FUNCTION app.relation_edge_rows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.page WHERE id = NEW.from_row AND kind = 'row' AND parent_id = NEW.database_id)
     OR NOT EXISTS (SELECT 1 FROM app.page WHERE id = NEW.to_row AND kind = 'row') THEN
    RAISE EXCEPTION 'an edge joins two rows, the first in its database' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER relation_edge_rows BEFORE INSERT OR UPDATE OF from_row, to_row, database_id ON app.relation_edge
  FOR EACH ROW EXECUTE FUNCTION app.relation_edge_rows();

-- A database that moves between sections, changes owner, or whose owner leaves, takes all its tables with it.
CREATE FUNCTION app.database_follow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE app.database_property SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.formula_definition SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.database_view SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.row_values SET scope = NEW.scope WHERE database_id = NEW.id;
  UPDATE app.relation_edge SET scope = NEW.scope WHERE database_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER database_follow AFTER UPDATE OF workspace_id, scope, owner_id, owner_removed ON app.page
  FOR EACH ROW WHEN (NEW.kind = 'database' AND (OLD.workspace_id, OLD.scope, OLD.owner_id, OLD.owner_removed) IS DISTINCT FROM (NEW.workspace_id, NEW.scope, NEW.owner_id, NEW.owner_removed))
  EXECUTE FUNCTION app.database_follow();

-- A formula source that lost a revision race, or whose chain broke, for its author. `id` is `installId:opId`.
CREATE TABLE app.property_conflicts (
  id               text PRIMARY KEY,
  workspace_id     text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  property_id      text NOT NULL REFERENCES app.database_property (id) ON DELETE CASCADE,
  author_id        text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  source           text NOT NULL,
  language_version integer NOT NULL,
  base_rev         integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX property_conflicts_author ON app.property_conflicts (author_id);
CREATE INDEX property_conflicts_age ON app.property_conflicts (created_at);

ALTER TABLE app.write_ledger ADD COLUMN rev integer;

ALTER PUBLICATION powersync ADD TABLE app.database_property, app.formula_definition, app.database_view, app.row_values, app.relation_edge, app.property_conflicts;
GRANT SELECT ON app.database_property, app.formula_definition, app.database_view, app.row_values, app.relation_edge, app.property_conflicts TO powersync_role;
