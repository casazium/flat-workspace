-- M3 PR 6c: the server's graph status of each formula and rollup property (formula semantics, sections 9a and 12),
-- for database guests, who don't hold the databases a property's dependencies may reach. apps/server computes it with
-- @workspace/formula's formulaGraphStatus over the workspace section's whole schema, in the transaction of each upload
-- that changes a property, a formula's definition or a database page (decision 0053). Only guests sync it.

CREATE TABLE app.formula_graph_status (
  id                text PRIMARY KEY REFERENCES app.database_property (id) ON DELETE CASCADE,
  database_id       text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id      text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  state             text NOT NULL CHECK (state IN ('ok', 'cycle', 'depth', 'deleted')),
  effective_version integer NOT NULL CHECK (effective_version > 0),
  date_target       boolean NOT NULL
);
CREATE INDEX formula_graph_status_database ON app.formula_graph_status (database_id);
CREATE INDEX formula_graph_status_workspace ON app.formula_graph_status (workspace_id);

ALTER PUBLICATION powersync ADD TABLE app.formula_graph_status;
GRANT SELECT ON app.formula_graph_status TO powersync_role;
