-- Attachments (M4 PR 1; docs/design/m4-import.md, "Attachments"; decision 0060).
--
-- An attachment is a file uploaded to a page: an image or file block in that page's body names it by id. Its bytes are
-- kept outside Postgres, by the API's file store, under the workspace and the bytes' SHA-256, so the same file uploaded
-- twice in one workspace is stored and counted once. Who may read it is decided by its page: whoever may read the page
-- may read the attachment, so a share, a revocation, a Private section or the trash applies to it with no rows of its
-- own. Deleting a page for good deletes its attachments' rows; the file store's sweep then removes bytes nothing uses.
CREATE TABLE app.attachment (
  id           text PRIMARY KEY CHECK (id ~ '^a_[A-Za-z0-9_-]{16,64}$'),
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  page_id      text NOT NULL REFERENCES app.page (id) ON DELETE CASCADE,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  size         bigint NOT NULL CHECK (size >= 0),
  media_type   text NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream')),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  created_by   text REFERENCES auth."user" (id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attachment_page ON app.attachment (page_id);
CREATE INDEX attachment_content ON app.attachment (workspace_id, content_hash);

-- An attachment's page is in its workspace: a page in another workspace can't lend it access.
CREATE FUNCTION app.attachment_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.page WHERE id = NEW.page_id AND workspace_id = NEW.workspace_id) THEN
    RAISE EXCEPTION 'attachment % is in workspace % but its page % is not', NEW.id, NEW.workspace_id, NEW.page_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attachment_workspace BEFORE INSERT OR UPDATE OF workspace_id, page_id ON app.attachment FOR EACH ROW EXECUTE FUNCTION app.attachment_workspace();

-- The bytes a workspace stores: each distinct file once.
CREATE FUNCTION app.workspace_attachment_bytes(workspace text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(size), 0)::bigint FROM (SELECT DISTINCT ON (content_hash) size FROM app.attachment WHERE workspace_id = workspace) AS files
$$;
