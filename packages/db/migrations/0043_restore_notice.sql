-- Who has been told of a restore (M7 PR 7; docs/design/m7-7-acceptance.md; decision 0099).

-- `admin tell-owners --send` writes a row after each email it sends, so a run that stops partway sends only the rest
-- when run again. One row per account and restore moment: a different moment is a new round. An account's rows go
-- with it. A database restored again loses its rows with everything else, which is right: that is a new restore.
CREATE TABLE meta.restore_notice (
  user_id     text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  restored_to timestamptz NOT NULL,
  sent_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, restored_to)
);
