-- Email for unread notifications (M5 PR 3; docs/design/m5-comments.md, "Email"; decision 0067).

-- When the person was last told: at first, when the notification was made; again when an edit turns a reply into a
-- mention. Email waits from here. Notifications from before this migration count as told long ago, so switching email on
-- doesn't send people their backlog. Not synced.
ALTER TABLE app.notification ADD COLUMN told_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE app.notification ALTER COLUMN told_at SET DEFAULT now();
CREATE INDEX notification_unread ON app.notification (told_at) WHERE read_at IS NULL;

-- What a person chose about a workspace's notifications; no row means the defaults. Synced to its person alone, so
-- their devices show it, and written by them or by the unsubscribe link in an email. It outlives a membership: someone
-- who turned email off and is invited back still has it off.
CREATE TABLE app.notification_setting (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  email        boolean NOT NULL DEFAULT true,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id),
  CHECK (id = user_id || ':' || workspace_id)
);

-- How far each person's email has got, a row per workspace: everything told up to `sent_until` has been sent or passed
-- over. `retry_at` holds them back after a failure, and while a server is sending (its lease). Never synced: kept here
-- rather than on the notification, so sending mail costs no one a sync.
CREATE TABLE app.notification_email (
  user_id      text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  sent_until   timestamptz NOT NULL DEFAULT '-infinity',
  failures     int NOT NULL DEFAULT 0 CHECK (failures >= 0),
  retry_at     timestamptz,
  PRIMARY KEY (user_id, workspace_id)
);

ALTER PUBLICATION powersync ADD TABLE app.notification_setting;
GRANT SELECT ON app.notification_setting TO powersync_role;
