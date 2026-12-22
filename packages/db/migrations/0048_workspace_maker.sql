-- Who made a workspace (docs/design/ui-step-4.md, "4b"; decision 0129): each person may make a few on the Free plan,
-- counted by this. Null for the operator's, so for every one made before this, and once its maker's account is deleted.
-- Not synced to devices: PowerSync's queries name the columns they send.
ALTER TABLE app.workspace ADD COLUMN created_by text REFERENCES auth."user" (id) ON DELETE SET NULL;
CREATE INDEX workspace_maker ON app.workspace (created_by) WHERE created_by IS NOT NULL;
