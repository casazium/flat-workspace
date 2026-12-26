-- Search reads each team's changed pages in turn (decision 0162). Until now they were read in one line, oldest first, so
-- a page typed after another team's import of thousands waited for all of them.

-- Whose page it is, so the worker can go from team to team. '' when the page was gone before its change was folded, or
-- when a server from before this migration made it due: those take turns as one team.
ALTER TABLE app.page_text_due ADD COLUMN workspace_id text NOT NULL DEFAULT '';

-- The teams with a page due are read from it by skipping from one to the next, and a team's longest waiting page is its
-- first entry there.
CREATE INDEX page_text_due_turns ON app.page_text_due (fresh, workspace_id, due_at);
DROP INDEX app.page_text_due_next;
-- After the index is made: made after it, Postgres may not use the index until every transaction open now has ended.
UPDATE app.page_text_due d SET workspace_id = p.workspace_id FROM app.page p WHERE p.id = d.page_id;

-- As in 0027, with each page's team. It's looked up page by page: joined, a list last measured during an import made
-- Postgres read every page there is to fold one.
CREATE OR REPLACE FUNCTION app.page_text_fold(batch integer DEFAULT 50000, OUT pages integer, OUT taken integer) LANGUAGE plpgsql AS $$
BEGIN
  -- One fold at a time, on every server: a second would only wait on the first's rows, then find them gone.
  PERFORM pg_advisory_xact_lock(hashtext('app.page_text_fold'));
  WITH gone AS (
    DELETE FROM app.page_text_changed WHERE ctid IN (SELECT ctid FROM app.page_text_changed LIMIT batch)
    RETURNING page_id, database_id, at
  ), databases AS (
    INSERT INTO app.database_text_due AS d (database_id, stamp)
    SELECT database_id, nextval('app.page_text_stamp') FROM (SELECT DISTINCT database_id FROM gone WHERE database_id IS NOT NULL) s
    ORDER BY database_id
    ON CONFLICT (database_id) DO UPDATE SET stamp = EXCLUDED.stamp
  ), changed AS (
    SELECT page_id, min(at) AS first_at, max(at) AS last_at FROM gone WHERE page_id IS NOT NULL GROUP BY page_id
  ), due AS (
    INSERT INTO app.page_text_due AS d (page_id, workspace_id, stamp, due_at, first_at, fresh)
    SELECT c.page_id, COALESCE((SELECT p.workspace_id FROM app.page p WHERE p.id = c.page_id), ''), nextval('app.page_text_stamp'), LEAST(c.last_at + interval '2 seconds', c.first_at + interval '10 seconds'), c.first_at, true
    FROM changed c ORDER BY c.page_id
    ON CONFLICT (page_id) DO UPDATE SET
      workspace_id = EXCLUDED.workspace_id,
      stamp = EXCLUDED.stamp,
      due_at = CASE WHEN d.fresh THEN LEAST(EXCLUDED.due_at, d.first_at + interval '10 seconds') ELSE EXCLUDED.due_at END,
      first_at = CASE WHEN d.fresh THEN d.first_at ELSE EXCLUDED.first_at END,
      fresh = true
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM due), (SELECT count(*) FROM gone) INTO pages, taken;
END $$;
