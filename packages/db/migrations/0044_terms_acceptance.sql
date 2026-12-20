-- Who accepted which version of the beta terms, and when (decision 0107).

-- One row per account and version: a new version is asked for again, and the earlier rows stay as the record of what
-- was accepted before. An account's rows go with it, like the rest of its data.
CREATE TABLE meta.terms_acceptance (
  user_id     text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  version     text NOT NULL CHECK (version ~ '^\d{4}-\d{2}-\d{2}$'),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, version)
);
