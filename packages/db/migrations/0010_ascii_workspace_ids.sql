-- Workspace ids are printable ASCII, no spaces: they travel in the x-workspace-id header, which browsers refuse to
-- send with other characters, so a workspace whose id has them could never be opened. NOT VALID: the check holds for
-- every new or changed row, and a workspace made before it keeps its id.
ALTER TABLE app.workspace ADD CONSTRAINT workspace_id_ascii CHECK (id ~ '^[!-~]{1,200}$') NOT VALID;
