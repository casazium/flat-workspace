-- Files outlive their page (docs/design/delete-for-good.md, part 1; decision 0159). A picture copied to another page
-- holds the same file's id, so the file must neither go nor stop loading when the page it was added to does.

-- Null once the file's own page was deleted for good. Until now the file's row went with the page.
ALTER TABLE app.attachment ALTER COLUMN page_id DROP NOT NULL;
ALTER TABLE app.attachment DROP CONSTRAINT attachment_page_id_fkey;
ALTER TABLE app.attachment ADD CONSTRAINT attachment_page_id_fkey FOREIGN KEY (page_id) REFERENCES app.page (id) ON DELETE SET NULL;

-- What became of a file after its page was deleted. Null while the page is there, or until the file was looked for.
-- 'alone': no page has been found to show it since. It doesn't count toward storage, and goes after a week.
-- 'shown': another page or a kept version has. It counts, and goes a month after no page shows it, as any removed file.
ALTER TABLE app.attachment
  ADD COLUMN after_page text CHECK (after_page IN ('alone', 'shown')),
  ADD CONSTRAINT attachment_after_page CHECK (after_page IS NULL OR page_id IS NULL);

-- An attachment's page, where it has one, is in its workspace.
CREATE OR REPLACE FUNCTION app.attachment_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.page_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.page WHERE id = NEW.page_id AND workspace_id = NEW.workspace_id) THEN
    RAISE EXCEPTION 'attachment % is in workspace % but its page % is not', NEW.id, NEW.workspace_id, NEW.page_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- The other pages of its workspace that show a file, those in the trash too, as last looked for. It only says which
-- pages to ask about: who may open each is decided at every request.
CREATE TABLE app.attachment_shown (
  attachment_id text NOT NULL REFERENCES app.attachment (id) ON DELETE CASCADE,
  page_id       text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  PRIMARY KEY (attachment_id, page_id)
);
CREATE INDEX attachment_shown_page ON app.attachment_shown (page_id);
CREATE FUNCTION app.attachment_shown_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.attachment a JOIN app.page p ON p.workspace_id = a.workspace_id WHERE a.id = NEW.attachment_id AND p.id = NEW.page_id) THEN
    RAISE EXCEPTION 'attachment % and page % are not in one workspace', NEW.attachment_id, NEW.page_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attachment_shown_workspace BEFORE INSERT OR UPDATE ON app.attachment_shown FOR EACH ROW EXECUTE FUNCTION app.attachment_shown_workspace();

-- When a workspace's files were last looked for, and whether they must be again. No foreign key: a workspace's purge
-- deletes its pages, which asks for a look at it. The server drops the rows of workspaces that are gone.
CREATE SEQUENCE app.file_look_stamp;
CREATE TABLE app.file_look (
  workspace_id text PRIMARY KEY,
  -- Set when something asks for a look, and back to null by a look begun after that. Each asking has its own number.
  asked        bigint,
  -- When that look may begin: at once for a page put in the trash, or 10 seconds after the last look, and a minute after the last look for a reader's asking.
  due_at       timestamptz,
  -- The number the newest look had as it began: one that read earlier, and finishes later, writes nothing.
  looked       bigint,
  -- When it began.
  looked_at    timestamptz,
  CONSTRAINT file_look_due CHECK ((asked IS NULL) = (due_at IS NULL))
);
CREATE INDEX file_look_asked ON app.file_look (asked) WHERE asked IS NOT NULL;

CREATE FUNCTION app.ask_file_look(workspace text, due timestamptz DEFAULT now()) RETURNS void LANGUAGE sql AS $$
  INSERT INTO app.file_look (workspace_id, asked, due_at) VALUES (workspace, nextval('app.file_look_stamp'), due)
  ON CONFLICT (workspace_id) DO UPDATE SET asked = EXCLUDED.asked,
    -- Ten seconds apart at least: a page put in the trash and restored over and over mustn't keep every other workspace waiting.
    due_at = LEAST(app.file_look.due_at, GREATEST(EXCLUDED.due_at, app.file_look.looked_at + interval '10 seconds'))
$$;

-- A page deleted for good, whatever deleted it, leaves its files without one. Asked once in a transaction for a
-- workspace: each file is its own update, and asking for every one took 54 seconds for 32,000. The setting ends with the
-- transaction, and goes back with a savepoint, as the asking does.
CREATE FUNCTION app.attachment_page_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.file_look_asked', true) IS DISTINCT FROM NEW.workspace_id THEN
    PERFORM app.ask_file_look(NEW.workspace_id);
    PERFORM set_config('app.file_look_asked', NEW.workspace_id, true);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER attachment_page_gone AFTER UPDATE OF page_id ON app.attachment FOR EACH ROW
  WHEN (OLD.page_id IS NOT NULL AND NEW.page_id IS NULL) EXECUTE FUNCTION app.attachment_page_gone();

-- Pages put in the trash, whatever put them there, that own a file or show another page's. Once for each statement,
-- as a table goes to the trash with all its rows.
CREATE FUNCTION app.page_trashed_files() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.ask_file_look(w.workspace_id) FROM (
    SELECT DISTINCT n.workspace_id FROM new_pages n JOIN old_pages o ON o.id = n.id
     WHERE o.trashed_at IS NULL AND n.trashed_at IS NOT NULL
       AND (EXISTS (SELECT 1 FROM app.attachment a WHERE a.page_id = n.id) OR EXISTS (SELECT 1 FROM app.attachment_shown s WHERE s.page_id = n.id))
     ORDER BY n.workspace_id
  ) AS w;
  RETURN NULL;
END $$;
CREATE TRIGGER page_trashed_files AFTER UPDATE ON app.page REFERENCING OLD TABLE AS old_pages NEW TABLE AS new_pages
  FOR EACH STATEMENT EXECUTE FUNCTION app.page_trashed_files();

-- Pictures copied from a page that is in the trash now are missing from the copies: looked for as the server starts.
INSERT INTO app.file_look (workspace_id, asked, due_at)
SELECT w.workspace_id, nextval('app.file_look_stamp'), now()
  FROM (SELECT DISTINCT a.workspace_id FROM app.attachment a JOIN app.page p ON p.id = a.page_id WHERE p.trashed_at IS NOT NULL) AS w;

-- The bytes a workspace stores: each distinct file once, but for those only a deleted page had.
CREATE OR REPLACE FUNCTION app.workspace_attachment_bytes(workspace text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(size), 0)::bigint
    FROM (SELECT DISTINCT ON (content_hash) size FROM app.attachment WHERE workspace_id = workspace AND after_page IS DISTINCT FROM 'alone') AS files
$$;
-- Of those, what only removed files hold.
CREATE OR REPLACE FUNCTION app.workspace_removed_bytes(workspace text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(size), 0)::bigint
    FROM (SELECT max(size) AS size FROM app.attachment WHERE workspace_id = workspace AND after_page IS DISTINCT FROM 'alone' GROUP BY content_hash HAVING bool_and(unused_days > 0)) AS files
$$;
