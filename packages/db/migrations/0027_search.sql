-- Search (M1b PR 2; docs/design/m1b-workspace.md, "Search: the index"; decision 0073).
--
-- 1. `app.page_text` and `app.page_words`: each page's text and words for search, read from its title, its searchable
--    cells and its body by a worker in apps/server (search/indexer.ts), with the word rules of packages/search. Never
--    synced or published: search is answered by the server, which checks access in the same statement. Deleted with
--    the page. The words have a narrow table of their own, so a search reads only them (decision 0073).
-- 2. `app.page_text_changed`: every change to a page's text or a database's properties, written by the triggers below
--    whichever way a change comes in (typing, uploads, imports, restores, repairs, the demo seed). The triggers only add
--    a row here, which waits for no one, so two saves of one page never wait on each other, however long either takes.
--    The worker folds it into the two tables below about once a second (`app.page_text_fold()`). No foreign keys: with
--    one, a save and a page's deletion could each wait for the other.
-- 3. `app.page_text_due`: the pages whose text needs reading again, and when. Written only by the worker.
-- 4. `app.database_text_due`: databases whose properties changed in a way that changes what of their rows is searched.
--    The worker spreads each over its rows, so an upload never marks 50,000 rows itself.

-- Every change stamps its page from this one sequence, so no stamp is used twice and a later change always has a
-- higher one. The worker keeps text read after a stamp only if nothing later is stored.
CREATE SEQUENCE app.page_text_stamp;

CREATE TABLE app.page_text (
  page_id      text PRIMARY KEY REFERENCES app.page (id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  -- The text and web-address cells of a row, as [[property id, text], ...], for showing where a match is.
  cells        jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(cells) = 'array'),
  -- The body block by block, as [[block id or null, text], ...]; mentions and page links as ids (packages/search).
  blocks       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(blocks) = 'array'),
  -- packages/search's WORD_RULES the words were made with; text made with older rules is read again.
  rules        integer NOT NULL CHECK (rules > 0),
  stamp        bigint NOT NULL,
  read_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX page_text_workspace ON app.page_text (workspace_id);

-- Written with its page's text, in the same statement, and only when that is. A search reads every matching page's
-- words in a workspace, up to 50,000: here they are all it reads, and lz4 unpacks four times as fast as Postgres's
-- default (measured in decision 0073).
CREATE TABLE app.page_words (
  page_id      text PRIMARY KEY REFERENCES app.page_text (page_id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  -- Title (weight A), cells (B) and body (C), as packages/search splits them, each word at position 1: Postgres keeps
  -- weights on positions, and only which words a page has counts.
  words        tsvector COMPRESSION lz4 NOT NULL
);
-- A search picks out the workspace's pages first, then matches their words (the plan measured this faster than a GIN
-- index shared by every workspace for the beginnings of words), so there is no index on `words`.
CREATE INDEX page_words_workspace ON app.page_words (workspace_id);

CREATE TABLE app.page_text_due (
  page_id      text PRIMARY KEY,
  stamp        bigint NOT NULL,
  -- When to read it: 2 seconds after the last change, but at most 10 after the first one not yet read.
  due_at       timestamptz NOT NULL,
  first_at     timestamptz NOT NULL,
  -- Changed by someone, rather than waiting for a catch-up: read first.
  fresh        boolean NOT NULL,
  -- A worker is reading it until then.
  lease_until  timestamptz
);
CREATE INDEX page_text_due_next ON app.page_text_due (fresh DESC, due_at);

CREATE TABLE app.database_text_due (
  database_id text PRIMARY KEY,
  stamp       bigint NOT NULL
);

CREATE TABLE app.page_text_changed (
  page_id     text,
  database_id text,
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (num_nonnulls(page_id, database_id) = 1)
)
-- Emptied every second: vacuum it often, by a number of rows rather than a share of a table that is nearly always empty,
-- and never shorten its file, which takes a lock every save's trigger would wait on.
WITH (vacuum_truncate = false, autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 10000,
      autovacuum_vacuum_insert_scale_factor = 0, autovacuum_vacuum_insert_threshold = 10000);

CREATE FUNCTION app.page_text_mark(page text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO app.page_text_changed (page_id) VALUES (page)
$$;

-- Takes up to `batch` of the changes written down so far (those of transactions still open stay for the next fold) and
-- makes each changed page due with a new stamp, so text read before the change is never kept: due 2 seconds after its
-- last change, or 10 seconds after its first one not yet read, if sooner. Returns how many pages it made due and how
-- many changes it took; the worker folds again while a batch comes back full, each in a transaction of its own, so a
-- backlog left while no worker ran never holds the due rows long. A page's changes split between batches are safe:
-- each fold gives it a newer stamp.
CREATE FUNCTION app.page_text_fold(batch integer DEFAULT 50000, OUT pages integer, OUT taken integer) LANGUAGE plpgsql AS $$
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
    INSERT INTO app.page_text_due AS d (page_id, stamp, due_at, first_at, fresh)
    SELECT page_id, nextval('app.page_text_stamp'), LEAST(last_at + interval '2 seconds', first_at + interval '10 seconds'), first_at, true
    FROM changed ORDER BY page_id
    ON CONFLICT (page_id) DO UPDATE SET
      stamp = EXCLUDED.stamp,
      due_at = CASE WHEN d.fresh THEN LEAST(EXCLUDED.due_at, d.first_at + interval '10 seconds') ELSE EXCLUDED.due_at END,
      first_at = CASE WHEN d.fresh THEN d.first_at ELSE EXCLUDED.first_at END,
      fresh = true
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM due), (SELECT count(*) FROM gone) INTO pages, taken;
END $$;

CREATE FUNCTION app.page_text_page_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.page_text_mark(NEW.id);
  RETURN NULL;
END $$;
-- The page service writes the title with every save, and the nightly upkeep writes it back unchanged: only a real
-- change counts.
CREATE TRIGGER page_text_page_made AFTER INSERT ON app.page FOR EACH ROW EXECUTE FUNCTION app.page_text_page_changed();
CREATE TRIGGER page_text_page_changed AFTER UPDATE OF title, workspace_id ON app.page FOR EACH ROW
  WHEN (OLD.title IS DISTINCT FROM NEW.title OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id)
  EXECUTE FUNCTION app.page_text_page_changed();

CREATE FUNCTION app.page_text_body_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.page_text_mark(NEW.page_id);
  RETURN NULL;
END $$;
-- Opening a page writes its body's holder, not its snapshot: only the snapshot counts.
CREATE TRIGGER page_text_body_made AFTER INSERT ON page_bodies.page_body FOR EACH ROW EXECUTE FUNCTION app.page_text_body_changed();
CREATE TRIGGER page_text_body_changed AFTER UPDATE OF snapshot ON page_bodies.page_body FOR EACH ROW
  WHEN (OLD.snapshot IS DISTINCT FROM NEW.snapshot)
  EXECUTE FUNCTION app.page_text_body_changed();
CREATE TRIGGER page_text_update_saved AFTER INSERT ON page_bodies.page_update FOR EACH ROW EXECUTE FUNCTION app.page_text_body_changed();

CREATE FUNCTION app.page_text_cells_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.page_text_mark(NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER page_text_cells_made AFTER INSERT ON app.row_values FOR EACH ROW EXECUTE FUNCTION app.page_text_cells_changed();
CREATE TRIGGER page_text_cells_changed AFTER UPDATE OF cells ON app.row_values FOR EACH ROW
  WHEN (OLD.cells IS DISTINCT FROM NEW.cells)
  EXECUTE FUNCTION app.page_text_cells_changed();

-- A property made, deleted, restored or changed in type changes which of its database's cells are searched.
CREATE FUNCTION app.page_text_property_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  db text := CASE WHEN TG_OP = 'DELETE' THEN OLD.database_id ELSE NEW.database_id END;
BEGIN
  INSERT INTO app.page_text_changed (database_id) VALUES (db);
  RETURN NULL;
END $$;
CREATE TRIGGER page_text_property_made AFTER INSERT OR DELETE ON app.database_property FOR EACH ROW EXECUTE FUNCTION app.page_text_property_changed();
CREATE TRIGGER page_text_property_changed AFTER UPDATE OF property, database_id ON app.database_property FOR EACH ROW
  WHEN (OLD.property->>'type' IS DISTINCT FROM NEW.property->>'type' OR OLD.property->>'deletedAt' IS DISTINCT FROM NEW.property->>'deletedAt'
        OR OLD.database_id IS DISTINCT FROM NEW.database_id)
  EXECUTE FUNCTION app.page_text_property_changed();

-- Every page there is now waits for its first reading, after anything someone changes.
INSERT INTO app.page_text_due (page_id, stamp, due_at, first_at, fresh)
  SELECT id, nextval('app.page_text_stamp'), now(), now(), false FROM app.page;
