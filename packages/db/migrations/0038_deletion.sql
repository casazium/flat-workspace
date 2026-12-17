-- Deleting a workspace and an account (M7 PR 4; docs/design/m7-beta.md, "Deleting a workspace and an account";
-- decision 0092).

-- A deleted workspace is kept, seen by no one, for 30 days, so the operator can undo the deletion; then the nightly
-- purge deletes it and everything that cascades from it. `deleted_by` names the account that deleted it, with no
-- foreign key, so the record outlives that account.
ALTER TABLE app.workspace
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by text CHECK (deleted_by IS NULL OR deleted_at IS NOT NULL);
CREATE INDEX workspace_deleted ON app.workspace (deleted_at) WHERE deleted_at IS NOT NULL;

-- Why a membership was removed, when the removal must be told apart: `workspace_deleted` for memberships the
-- workspace's deletion removed, which an undo brings back. Memberships removed by a person have none, and keep their
-- removal through a deletion and its undo.
ALTER TABLE app.workspace_member
  ADD COLUMN removed_reason text CHECK (removed_reason IN ('workspace_deleted')),
  ADD CONSTRAINT workspace_member_reason CHECK (removed_reason IS NULL OR removed_at IS NOT NULL);

-- A formula conflict outlives its author's account, without the author, rather than going with it. Nobody syncs a
-- conflict without an author; it goes with its property or its workspace.
ALTER TABLE app.property_conflicts ALTER COLUMN author_id DROP NOT NULL;
ALTER TABLE app.property_conflicts DROP CONSTRAINT property_conflicts_author_id_fkey;
ALTER TABLE app.property_conflicts
  ADD CONSTRAINT property_conflicts_author_id_fkey FOREIGN KEY (author_id) REFERENCES auth."user" (id) ON DELETE SET NULL;

-- The plan a deletion ends is recorded as the deletion's, not as a change Stripe made.
ALTER TABLE app.workspace_plan_change DROP CONSTRAINT workspace_plan_change_made_by_check;
ALTER TABLE app.workspace_plan_change
  ADD CONSTRAINT workspace_plan_change_made_by_check CHECK (made_by IN ('operator', 'comp_end', 'stripe', 'check', 'migration', 'deletion'));
