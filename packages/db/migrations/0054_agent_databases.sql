-- Agents make databases (decision 0158): chat's Apply and the MCP server record one as an action of its own, once.
ALTER TABLE app.agent_action DROP CONSTRAINT agent_action_action_check;
ALTER TABLE app.agent_action ADD CONSTRAINT agent_action_action_check CHECK (action IN ('create_page', 'create_database', 'rename_page', 'move_page', 'trash_page', 'create_row', 'update_row', 'trash_row'));
