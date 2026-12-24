-- Emails sent and refused, counted by day (decision 0139): the operator is told before the provider's limit is reached,
-- and when sign-in codes aren't going out. No address and nothing a message said is kept.
CREATE TABLE meta.mail_count (
  -- In UTC, as providers with a daily limit count.
  day        date NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('code', 'notification', 'other')),
  sent       integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  refused    integer NOT NULL DEFAULT 0 CHECK (refused >= 0),
  sent_at    timestamptz,
  refused_at timestamptz,
  -- The provider's status and code, or that it didn't answer: never its words, which may quote the address.
  refusal    text CHECK (length(refusal) <= 200),
  PRIMARY KEY (day, kind)
);

-- What the operator was emailed about, and when they may be told again, so a restart or a second server doesn't repeat it.
CREATE TABLE meta.mail_alert (
  about    text PRIMARY KEY CHECK (about IN ('near', 'held', 'reached', 'refused')),
  again_at timestamptz NOT NULL,
  -- The first day of the limit's period it was told in, where periods have one: a new period is news at once.
  period   date
);
