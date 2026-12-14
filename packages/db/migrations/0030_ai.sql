-- AI: settings, the sealed key, usage and reservations (M6 PR 1; docs/design/m6-ai-mcp.md; decisions 0077-0079).
-- None of these tables is in the powersync publication or a table uploads write: only the server's AI routes read and
-- change them, so a device never holds a key, an endpoint or anyone's usage.

-- A workspace's choices, made by its owners and admins. No row means the defaults: AI on, managed, the server's cap.
-- `sealed_key`: a workspace's own provider key, encrypted by the server with AI_KEY_KEY, which isn't in the database;
-- `key_hint` its last four characters, to show. `key_broken_at`: the provider stopped taking it, so AI is off until an
-- admin saves another. `monthly_cap_micros`, `person_cap_micros`: an admin's own limits, in millionths of a dollar;
-- for managed AI the server's cap still applies when an admin's is higher.
CREATE TABLE app.ai_setting (
  workspace_id       text PRIMARY KEY REFERENCES app.workspace (id) ON DELETE CASCADE,
  ai_enabled         boolean NOT NULL DEFAULT true,
  mcp_enabled        boolean NOT NULL DEFAULT false,
  mode               text NOT NULL DEFAULT 'managed' CHECK (mode IN ('managed', 'anthropic-key', 'openai-key', 'endpoint')),
  model              text CHECK (model IS NULL OR length(model) BETWEEN 1 AND 200),
  sealed_key         bytea CHECK (sealed_key IS NULL OR length(sealed_key) BETWEEN 29 AND 4096),
  key_hint           text CHECK (key_hint IS NULL OR length(key_hint) BETWEEN 1 AND 4),
  endpoint_url       text CHECK (endpoint_url IS NULL OR length(endpoint_url) BETWEEN 1 AND 2000),
  key_broken_at      timestamptz,
  monthly_cap_micros bigint CHECK (monthly_cap_micros IS NULL OR monthly_cap_micros >= 0),
  person_cap_micros  bigint CHECK (person_cap_micros IS NULL OR person_cap_micros >= 0),
  updated_by         text REFERENCES auth."user" (id) ON DELETE SET NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- A provider's own key needs the key; an endpoint needs its address (its key is optional: many local ones have none).
  CHECK (mode NOT IN ('anthropic-key', 'openai-key') OR sealed_key IS NOT NULL),
  CHECK (mode <> 'endpoint' OR endpoint_url IS NOT NULL),
  CHECK ((sealed_key IS NULL) = (key_hint IS NULL))
);

-- Managed AI is on by default for new workspaces (question 1); workspaces that exist now didn't choose it, so they
-- start with it off until an owner or admin turns it on.
INSERT INTO app.ai_setting (workspace_id, ai_enabled) SELECT id, false FROM app.workspace;

-- A person's choice in a workspace: whether their Private pages may be sent when the workspace uses its own key or
-- endpoint, where an admin could read what is sent (question 2). Off unless they turn it on.
CREATE TABLE app.ai_person_setting (
  user_id         text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  workspace_id    text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  private_allowed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, workspace_id)
);

-- Every request to a model. A row is written, reserved at the most the request could cost, before it is sent; it is
-- settled at the real cost when the reply ends, or charged its reservation when the reply was cancelled, the
-- provider didn't say what it used, or it wasn't settled within ten minutes. `month` is the UTC month it started in.
-- `charged_micros` is what counts against caps (managed: the provider's price plus 10%); `cost_micros` the
-- provider's list price, null for a model without one. A person's rows lose their name when their account goes, and
-- rows older than 13 months are deleted.
CREATE TABLE app.ai_usage (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id    text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  user_id         text REFERENCES auth."user" (id) ON DELETE SET NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  month           date NOT NULL CHECK (extract(day FROM month) = 1),
  feature         text NOT NULL CHECK (feature IN ('inline')),
  mode            text NOT NULL CHECK (mode IN ('managed', 'anthropic-key', 'openai-key', 'endpoint')),
  model           text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  state           text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'settled', 'charged')),
  reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
  charged_micros  bigint CHECK (charged_micros >= 0),
  cost_micros     bigint CHECK (cost_micros >= 0),
  usage           jsonb CHECK (usage IS NULL OR jsonb_typeof(usage) = 'array'),
  settled_at      timestamptz,
  CHECK ((state = 'reserved') = (charged_micros IS NULL)),
  CHECK ((state = 'reserved') = (settled_at IS NULL))
);
CREATE INDEX ai_usage_workspace_month ON app.ai_usage (workspace_id, month);
CREATE INDEX ai_usage_user_started ON app.ai_usage (user_id, started_at);
CREATE INDEX ai_usage_reserved ON app.ai_usage (started_at) WHERE state = 'reserved';
CREATE INDEX ai_usage_started ON app.ai_usage (started_at);

-- What every workspace together has been charged or holds reserved in each month, for the server-wide budget: one
-- row a month, changed in the same transaction as the usage rows it adds up.
CREATE TABLE app.ai_month_total (
  month  date PRIMARY KEY CHECK (extract(day FROM month) = 1),
  micros bigint NOT NULL DEFAULT 0
);
