-- Deleting pages in the trash for good (docs/design/delete-for-good.md, part 2; decision 0164).

-- Deleting a page looks for what names it. Without these, each page deleted read all of these tables: a table of 20,000
-- rows took 34 seconds, holding its workspace's lock.
CREATE INDEX relation_edge_from ON app.relation_edge (from_row);
-- With the id: `row_values_row` and `relation_edge_rows` look a row up by its id and its parent, once for each row
-- written. Were this on the parent alone, Postgres could choose it over the primary key, and read the whole table each time.
CREATE INDEX page_parent ON app.page (parent_id, id) WHERE parent_id IS NOT NULL;
CREATE INDEX import_job_parent ON app.import_job (parent_id) WHERE parent_id IS NOT NULL;

-- What an import read before it started, with names and a few cells of each table, isn't kept once it has ended: they
-- would outlive a page deleted for good. Whether it was a whole export stays, which taking it back asks.
UPDATE app.import_job SET preview = CASE WHEN preview ? 'export' THEN jsonb_build_object('export', preview -> 'export') END
  WHERE state IN ('done', 'failed', 'cancelled') AND preview IS NOT NULL;

-- Who deleted which page for good, when, and how many pages went with it: kept 90 days, for a team that asks us. No
-- title, which would keep what they wanted gone. No reference to the page, which is gone. Not in the powersync
-- publication, and no screen shows it.
CREATE TABLE app.page_deletion (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  -- Null once the person's account is deleted.
  user_id      text REFERENCES auth."user" (id) ON DELETE SET NULL,
  page_id      text NOT NULL,
  -- With everything inside it, itself included.
  pages        integer NOT NULL CHECK (pages > 0),
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX page_deletion_at ON app.page_deletion (at);
CREATE INDEX page_deletion_workspace ON app.page_deletion (workspace_id);
CREATE INDEX page_deletion_user ON app.page_deletion (user_id) WHERE user_id IS NOT NULL;
