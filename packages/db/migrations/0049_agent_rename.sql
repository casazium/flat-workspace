-- Agents rename pages (decision 0132): chat's Apply and the MCP server record it as an action of its own.
ALTER TABLE app.agent_action DROP CONSTRAINT agent_action_action_check;
ALTER TABLE app.agent_action ADD CONSTRAINT agent_action_action_check CHECK (action IN ('create_page', 'rename_page', 'move_page', 'trash_page', 'create_row', 'update_row', 'trash_row'));
