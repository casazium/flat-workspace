-- Chat, and the notices at 80% and 100% of a month's AI limit (M6 PR 2c; docs/design/m6-ai-mcp.md, "Chat" and
-- "Metering and caps"; decision 0082).

-- Chat's requests are metered as inline assist's are, under a feature of their own.
ALTER TABLE app.ai_usage DROP CONSTRAINT ai_usage_feature_check;
ALTER TABLE app.ai_usage ADD CONSTRAINT ai_usage_feature_check CHECK (feature IN ('inline', 'chat'));

-- A notice to a workspace's owners and admins that its AI has used 80%, or all, of the month's limit. It is about the
-- workspace, not a page, so it has none; it opens the AI screen. Every other kind still needs its page, and a
-- mention still has no thread.
ALTER TABLE app.notification ALTER COLUMN page_id DROP NOT NULL;
ALTER TABLE app.notification DROP CONSTRAINT notification_kind_check;
ALTER TABLE app.notification ADD CONSTRAINT notification_kind_check CHECK (kind IN ('mention', 'comment_mention', 'reply', 'new_thread', 'ai_limit'));
DO $$
DECLARE
  name text;
BEGIN
  -- Migration 0022 left this CHECK unnamed: found by what it says.
  SELECT conname INTO STRICT name FROM pg_constraint
   WHERE conrelid = 'app.notification'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) = 'CHECK (((kind = ''mention''::text) = (thread_id IS NULL)))';
  EXECUTE format('ALTER TABLE app.notification DROP CONSTRAINT %I', name);
END $$;
ALTER TABLE app.notification ADD CONSTRAINT notification_thread_kind CHECK ((kind IN ('mention', 'ai_limit')) = (thread_id IS NULL));
ALTER TABLE app.notification ADD CONSTRAINT notification_page_kind CHECK ((kind = 'ai_limit') = (page_id IS NULL));
-- One of each a month per person: the excerpt says which, and ai_notice (below) makes each go out once.

-- A notice about AI goes when its person is no longer an owner or admin of the workspace; the rest, as before, when
-- they can no longer see the page, and their stars with them (migration 0026's version of this function, kept whole).
-- The other two functions of 0022 and 0026 need no change: they match notifications by page, and these have none.
CREATE OR REPLACE FUNCTION app.notification_member_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n WHERE n.workspace_id = OLD.workspace_id AND n.user_id = OLD.user_id AND CASE
    WHEN n.kind = 'ai_limit' THEN NOT EXISTS (
      SELECT 1 FROM app.workspace_member m WHERE m.workspace_id = n.workspace_id AND m.user_id = n.user_id AND m.removed_at IS NULL AND m.role IN ('owner', 'admin'))
    ELSE NOT app.sees_page(n.user_id, n.page_id)
  END;
  DELETE FROM app.favorite f WHERE f.workspace_id = OLD.workspace_id AND f.user_id = OLD.user_id AND NOT app.sees_page(f.user_id, f.page_id);
  RETURN NULL;
END $$;

-- Which notices a workspace has had: one row per month and level, written in the transaction that tells its owners
-- and admins, so each goes out once however many requests cross the line together. Kept as long as usage is.
CREATE TABLE app.ai_notice (
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  month        date NOT NULL CHECK (extract(day FROM month) = 1),
  percent      smallint NOT NULL CHECK (percent IN (80, 100)),
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, month, percent)
);
