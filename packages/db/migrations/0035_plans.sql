-- Plans and their limits (M7 PR 1; docs/design/m7-beta.md, "Plans and their limits"; decision 0088). What each plan
-- allows lives in @workspace/schema/plans; the database keeps which plan a workspace is on and every change of it.
-- None of these tables is in the powersync publication: the API server alone reads and writes them.

-- A workspace's plan. No row: Free. `source` says where it came from: `stripe` (M7 PR 2 fills stripe_status and
-- period_end), `comped` (the operator, until comped_until, then Free) or `free`.
CREATE TABLE app.workspace_plan (
  workspace_id  text PRIMARY KEY REFERENCES app.workspace (id) ON DELETE CASCADE,
  plan          text NOT NULL CHECK (plan IN ('free', 'starter', 'team', 'business')),
  source        text NOT NULL CHECK (source IN ('free', 'stripe', 'comped')),
  stripe_status text CHECK (stripe_status IS NULL OR length(stripe_status) BETWEEN 1 AND 40),
  period_end    timestamptz,
  comped_until  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'free') = (plan = 'free')),
  CHECK ((source = 'comped') = (comped_until IS NOT NULL)),
  CHECK (source = 'stripe' OR (stripe_status IS NULL AND period_end IS NULL))
);

-- The plan in force at `p_at`: Free without a row, and Free once a comp has ended, before the nightly run records it.
CREATE FUNCTION app.workspace_plan_at(p_workspace text, p_at timestamptz) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT CASE WHEN p.source = 'comped' AND p.comped_until <= p_at THEN 'free' ELSE p.plan END
                     FROM app.workspace_plan p WHERE p.workspace_id = p_workspace), 'free')
$$;

-- Every change of a workspace's plan, from whatever made it: the operator, a comp's end, Stripe (PR 2) or this
-- migration. Each row keeps the history the plan allowed then, so how long versions are kept is worked out from this
-- log alone, and a later change to a plan's limits doesn't rewrite the past. Kept as long as the workspace.
CREATE TABLE app.workspace_plan_change (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  at           timestamptz NOT NULL DEFAULT now(),
  plan         text NOT NULL CHECK (plan IN ('free', 'starter', 'team', 'business')),
  source       text NOT NULL CHECK (source IN ('free', 'stripe', 'comped')),
  history_days integer NOT NULL CHECK (history_days BETWEEN 1 AND 36500),
  made_by      text NOT NULL CHECK (made_by IN ('operator', 'comp_end', 'stripe', 'check', 'migration')),
  comped_until timestamptz,
  CHECK ((source = 'comped') = (comped_until IS NOT NULL))
);
CREATE INDEX workspace_plan_change_at ON app.workspace_plan_change (workspace_id, at);

-- How many days of history a workspace keeps at `at`: the longest it has had on any day in the 90 days before, read
-- from the log. Before its first change a workspace was on Free, whose days the caller passes (they live in
-- @workspace/schema/plans, not here). So an upgrade lengthens history at once, and after any drop nothing older goes
-- for 90 days.
CREATE FUNCTION app.workspace_history_days(p_workspace text, p_at timestamptz, p_free_days integer) RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT GREATEST(
    -- The plan in force when the 90 days began.
    COALESCE((SELECT c.history_days FROM app.workspace_plan_change c
               WHERE c.workspace_id = p_workspace AND c.at <= p_at - interval '90 days' ORDER BY c.at DESC, c.id DESC LIMIT 1), p_free_days),
    -- And every plan the workspace moved to since.
    (SELECT max(c.history_days) FROM app.workspace_plan_change c
      WHERE c.workspace_id = p_workspace AND c.at > p_at - interval '90 days' AND c.at <= p_at))
$$;

-- Versions expire by the plan log at prune time now, not by a date stamped when each was saved, so the page service
-- no longer needs to know plans.
DROP INDEX page_bodies.page_history_expiry;
ALTER TABLE page_bodies.page_history DROP COLUMN expires_at;
CREATE INDEX page_history_taken ON page_bodies.page_history (taken_at);

-- A notice to a workspace's owners and admins about its plan: older history about to go, or a limit passed. Like
-- ai_limit's, it's about the workspace, not a page; the excerpt says which notice it is.
ALTER TABLE app.notification DROP CONSTRAINT notification_kind_check;
ALTER TABLE app.notification ADD CONSTRAINT notification_kind_check CHECK (kind IN ('mention', 'comment_mention', 'reply', 'new_thread', 'ai_limit', 'plan'));
ALTER TABLE app.notification DROP CONSTRAINT notification_thread_kind;
ALTER TABLE app.notification ADD CONSTRAINT notification_thread_kind CHECK ((kind IN ('mention', 'ai_limit', 'plan')) = (thread_id IS NULL));
ALTER TABLE app.notification DROP CONSTRAINT notification_page_kind;
ALTER TABLE app.notification ADD CONSTRAINT notification_page_kind CHECK ((kind IN ('ai_limit', 'plan')) = (page_id IS NULL));

-- 0032's function, with plan notices going, as AI's do, when their person is no longer an owner or admin.
CREATE OR REPLACE FUNCTION app.notification_member_gone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.notification n WHERE n.workspace_id = OLD.workspace_id AND n.user_id = OLD.user_id AND CASE
    WHEN n.kind IN ('ai_limit', 'plan') THEN NOT EXISTS (
      SELECT 1 FROM app.workspace_member m WHERE m.workspace_id = n.workspace_id AND m.user_id = n.user_id AND m.removed_at IS NULL AND m.role IN ('owner', 'admin'))
    ELSE NOT app.sees_page(n.user_id, n.page_id)
  END;
  DELETE FROM app.favorite f WHERE f.workspace_id = OLD.workspace_id AND f.user_id = OLD.user_id AND NOT app.sees_page(f.user_id, f.page_id);
  RETURN NULL;
END $$;

-- Which plan notices a workspace has had, so each goes out once however often the nightly check runs. `about` names
-- the notice: `history:<when older versions go>`, or a limit (`members`, `storage`, `ai`, `fair_use`), whose row is
-- deleted once the workspace is back within it, so passing it again tells owners again.
CREATE TABLE app.plan_notice (
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  about        text NOT NULL CHECK (about ~ '^(members|storage|ai|fair_use|history:[0-9]{4}-[0-9]{2}-[0-9]{2})$'),
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, about)
);

-- Workspaces partners already use (staging) become comped Team for 12 months from today (question 2).
INSERT INTO app.workspace_plan (workspace_id, plan, source, comped_until)
  SELECT id, 'team', 'comped', now() + interval '12 months' FROM app.workspace;
INSERT INTO app.workspace_plan_change (workspace_id, plan, source, history_days, made_by, comped_until)
  SELECT workspace_id, plan, source, 365, 'migration', comped_until FROM app.workspace_plan;
