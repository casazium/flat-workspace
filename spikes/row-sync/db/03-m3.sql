-- M3 PR 1: the database tables the write contract's spike needs (docs/design/m3-databases.md, "Storage";
-- formula-write-contract.md). A database is a `page`; these tables hold its properties, formula sources and rows.
--
-- Idempotent: src/m3/schema-sql.ts runs this file on an existing spike database too, so a local stack picks it up
-- without `docker compose down -v` (which would also drop the development databases in the same container).
-- No foreign keys: spike B's and M2's resets truncate `page` and `workspace` without knowing these tables.

-- One row per property. `property` is the Property JSON of packages/schema.
CREATE TABLE IF NOT EXISTS database_property (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL,
  database_id  text NOT NULL,
  position     text NOT NULL,
  property     text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS database_property_workspace ON database_property (workspace_id);

-- One per formula property, its id the property's. `rev` is assigned only by the server, from 0.
CREATE TABLE IF NOT EXISTS formula_definition (
  id               text PRIMARY KEY,
  workspace_id     text NOT NULL,
  database_id      text NOT NULL,
  language_version integer NOT NULL DEFAULT 1,
  source           text NOT NULL DEFAULT '',
  rev              integer NOT NULL DEFAULT 0,
  updated_by       text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS formula_definition_workspace ON formula_definition (workspace_id);

-- One per database row: its cells, keyed by property id. (The plan calls the column `values`, a keyword in both
-- Postgres and SQLite; `cells` needs no quoting on either side.)
CREATE TABLE IF NOT EXISTS row_values (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL,
  database_id  text NOT NULL,
  cells        jsonb NOT NULL DEFAULT '{}',
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS row_values_workspace ON row_values (workspace_id);

-- A formula source that lost a revision race, kept for its author (write contract §5). Synced only to them.
CREATE TABLE IF NOT EXISTS property_conflicts (
  id               text PRIMARY KEY,
  workspace_id     text NOT NULL,
  property_id      text NOT NULL,
  author_id        text NOT NULL,
  source           text NOT NULL,
  language_version integer NOT NULL,
  base_rev         integer NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS property_conflicts_author ON property_conflicts (author_id);

-- The revision a definition write produced, so a later write naming it in `afterOpId` can continue the chain.
ALTER TABLE write_ledger ADD COLUMN IF NOT EXISTS rev integer;

GRANT SELECT ON database_property, formula_definition, row_values, property_conflicts TO powersync_role;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'powersync' AND tablename = 'row_values') THEN
    ALTER PUBLICATION powersync ADD TABLE database_property, formula_definition, row_values, property_conflicts;
  END IF;
END $$;
