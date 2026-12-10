-- Shares name their page's workspace (decision 0044, found by M2 PR 14d's 10,000-page timings).
--
-- PowerSync gives a person nothing at all past 1,000 parameter-query results (PSYNC_S2305). The member stream's
-- share query reached a workspace through a join on app.page, and a join's rows count one result each, so a member
-- of a workspace with more than about 1,000 pages received no rows whatever: no pages, members or links. With the
-- workspace on the share, the query filters on it with the same subquery as the stream's other queries, and a
-- workspace costs one result again.
--
-- The column follows the page, kept by triggers, so no writer has to set it: a share takes its page's workspace when
-- written, and a page's shares follow it should its workspace ever change (nothing changes it today).

ALTER TABLE app.page_share ADD COLUMN workspace_id text;
UPDATE app.page_share s SET workspace_id = p.workspace_id FROM app.page p WHERE p.id = s.page_id;
ALTER TABLE app.page_share
  ALTER COLUMN workspace_id SET NOT NULL,
  ADD CONSTRAINT page_share_workspace FOREIGN KEY (workspace_id) REFERENCES app.workspace (id) ON DELETE CASCADE;
CREATE INDEX page_share_workspace ON app.page_share (workspace_id);

CREATE FUNCTION app.page_share_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.workspace_id := (SELECT workspace_id FROM app.page WHERE id = NEW.page_id);
  RETURN NEW;
END $$;
CREATE TRIGGER page_share_workspace BEFORE INSERT OR UPDATE OF page_id, workspace_id ON app.page_share
  FOR EACH ROW EXECUTE FUNCTION app.page_share_workspace();

CREATE FUNCTION app.page_workspace_shares() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE app.page_share SET workspace_id = NEW.workspace_id WHERE page_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER page_workspace_shares AFTER UPDATE OF workspace_id ON app.page
  FOR EACH ROW WHEN (OLD.workspace_id IS DISTINCT FROM NEW.workspace_id) EXECUTE FUNCTION app.page_workspace_shares();
