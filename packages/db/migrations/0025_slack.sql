-- Slack messages for unread notifications (M5 PR 5; docs/design/m5-comments.md, "Slack"; decision 0069).

-- A workspace's Slack connection, made by an owner or admin. `token` is the bot's, encrypted by the server with a key
-- that isn't in the database. `broken_at`: Slack stopped taking the token, so someone must connect again. `hold_until`:
-- Slack asked us to wait. Never synced.
CREATE TABLE app.slack_install (
  workspace_id text PRIMARY KEY REFERENCES app.workspace (id) ON DELETE CASCADE,
  team_id      text NOT NULL CHECK (length(team_id) BETWEEN 1 AND 64),
  team_name    text NOT NULL,
  token        bytea NOT NULL,
  connected_by text REFERENCES auth."user" (id) ON DELETE SET NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  broken_at    timestamptz,
  hold_until   timestamptz
);
-- Two workspaces connected to one Slack team share the bot's token, so disconnecting one looks for the other.
CREATE INDEX slack_install_team ON app.slack_install (team_id);

-- What devices know of it: the Slack team's name while messages can be sent, else null. Kept by the trigger alone.
ALTER TABLE app.workspace ADD COLUMN slack_team text;
CREATE FUNCTION app.slack_install_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ws   text := CASE WHEN TG_OP = 'DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END;
  team text := CASE WHEN TG_OP = 'DELETE' THEN NULL WHEN NEW.broken_at IS NOT NULL THEN NULL ELSE NEW.team_name END;
BEGIN
  UPDATE app.workspace SET slack_team = team WHERE id = ws AND slack_team IS DISTINCT FROM team;
  RETURN NULL;
END $$;
CREATE TRIGGER slack_install_changed AFTER INSERT OR DELETE OR UPDATE OF team_name, broken_at ON app.slack_install
  FOR EACH ROW EXECUTE FUNCTION app.slack_install_changed();

-- A person's choice, beside their choice about email.
ALTER TABLE app.notification_setting ADD COLUMN slack boolean NOT NULL DEFAULT true;

-- How far each person's Slack messages have got, as app.notification_email says for email (migration 0023).
CREATE TABLE app.notification_slack (
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  sent_until   timestamptz NOT NULL DEFAULT '-infinity',
  failures     int NOT NULL DEFAULT 0 CHECK (failures >= 0),
  retry_at     timestamptz,
  PRIMARY KEY (user_id, workspace_id)
);
