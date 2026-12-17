-- OAuth clients' grant types, kept and enforced (M7 PR 6f; docs/design/m7-6f-tokens.md; decision 0096).

-- What a registered client may use. What a client asked for wasn't stored before this, so rows from before keep both,
-- as they have had: one that registered with authorization_code alone keeps getting refresh tokens until it
-- registers again.
ALTER TABLE app.oauth_client
  ADD COLUMN grant_types text[] NOT NULL DEFAULT ARRAY['authorization_code', 'refresh_token']
    CHECK (grant_types = ARRAY['authorization_code'] OR grant_types = ARRAY['authorization_code', 'refresh_token']);

-- Whether the client may refresh, fixed when the person approves: a client that changes its document later doesn't
-- change an approval or a connection already made. Rows from before this could refresh.
ALTER TABLE app.oauth_code ADD COLUMN refresh boolean NOT NULL DEFAULT true;
ALTER TABLE app.api_token ADD COLUMN refreshable boolean NOT NULL DEFAULT true;

-- A connection that can't refresh has an access token and no refresh token; its row is kept until the access token
-- would have expired, which pruning reads from refresh_expires.
ALTER TABLE app.oauth_grant_token
  ALTER COLUMN refresh_hash DROP NOT NULL,
  ADD CONSTRAINT oauth_grant_token_no_refresh CHECK (refresh_hash IS NOT NULL OR refresh_expires = access_expires);
