-- Page bodies (decision 0007): a snapshot per page plus an append-only log of Yjs updates, compacted into the
-- snapshot, with history snapshots that expire. One holder per page, fenced by holder_epoch.
CREATE SCHEMA page_bodies;

CREATE TABLE page_bodies.page_body (
  page_id      text PRIMARY KEY CHECK (length(trim(page_id)) > 0),
  snapshot     bytea NOT NULL,
  compacted_at timestamptz NOT NULL DEFAULT now(),
  holder_epoch bigint NOT NULL DEFAULT 0
);

CREATE TABLE page_bodies.page_update (
  seq        bigserial PRIMARY KEY,
  page_id    text NOT NULL REFERENCES page_bodies.page_body (page_id) ON DELETE CASCADE,
  update     bytea NOT NULL CHECK (length(update) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX page_update_page ON page_bodies.page_update (page_id, seq);

CREATE TABLE page_bodies.page_history (
  page_id    text NOT NULL REFERENCES page_bodies.page_body (page_id) ON DELETE CASCADE,
  taken_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot   bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  repaired   boolean NOT NULL DEFAULT false,
  note       jsonb,
  PRIMARY KEY (page_id, taken_at)
);
