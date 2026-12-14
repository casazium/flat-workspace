-- Agent edits (M6 PR 2b; docs/design/m6-ai-mcp.md, "Agent edits"; decision 0081).

-- Page text an agent changed, from chat's Apply or an MCP tool, is kept as a version of the page after the change, with
-- kind `agent`. Its note says how the agent was reached ({"via": "chat"|"mcp", "key": ..., "name": ...}); later
-- changes through the same chat or token within ten minutes update that version instead of adding one.
ALTER TABLE page_bodies.page_history DROP CONSTRAINT page_history_kind_check;
ALTER TABLE page_bodies.page_history ADD CONSTRAINT page_history_kind_check CHECK (kind IN ('edits', 'restore', 'import', 'repair', 'agent'));
ALTER TABLE page_bodies.page_history ADD CONSTRAINT page_history_agent_note CHECK (
  kind <> 'agent' OR COALESCE(jsonb_typeof(note) = 'object' AND note ->> 'via' IN ('chat', 'mcp') AND length(note ->> 'key') BETWEEN 1 AND 200, false)
);

-- Everything else an agent does: rows written, pages made, moved or trashed. People see their own, owners and admins
-- their workspace's; kept 90 days. Not in the powersync publication, and no upload writes it: only the server's agent
-- tools add rows. `key` is the chat panel or API token the action came through; `token_name` the token's name then.
CREATE TABLE app.agent_action (
  id           text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  -- Null once the person's account is deleted.
  user_id      text REFERENCES auth."user" (id) ON DELETE SET NULL,
  via          text NOT NULL CHECK (via IN ('chat', 'mcp')),
  key          text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  token_name   text CHECK (token_name IS NULL OR length(token_name) BETWEEN 1 AND 100),
  action       text NOT NULL CHECK (action IN ('create_page', 'move_page', 'trash_page', 'create_row', 'update_row', 'trash_row')),
  -- Null once the page is deleted for good.
  page_id      text REFERENCES app.page (id) ON DELETE SET NULL,
  -- What else there is to say, such as how many rows: an object, small.
  detail       jsonb CHECK (detail IS NULL OR (jsonb_typeof(detail) = 'object' AND length(detail::text) <= 2000)),
  at           timestamptz NOT NULL DEFAULT now(),
  CHECK (token_name IS NULL OR via = 'mcp')
);
CREATE INDEX agent_action_workspace_at ON app.agent_action (workspace_id, at DESC);
CREATE INDEX agent_action_user_at ON app.agent_action (user_id, at DESC);
CREATE INDEX agent_action_at ON app.agent_action (at);
-- Deleting a page sets its actions' page_id to null: this keeps that from scanning the table for each page.
CREATE INDEX agent_action_page ON app.agent_action (page_id) WHERE page_id IS NOT NULL;
