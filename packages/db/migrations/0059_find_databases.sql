-- Finding a workspace's databases, which every new or renamed database and every change to a property does (graph-status.ts),
-- without passing over all its pages and rows (decision 0187).
CREATE INDEX page_databases ON app.page (workspace_id, id) WHERE kind = 'database';
