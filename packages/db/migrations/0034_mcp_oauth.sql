-- Signing in to the MCP server with OAuth (M6 PR 4a; docs/design/m6-ai-mcp.md, "The MCP server"; decision 0085).
-- None of these tables is in the powersync publication or a table uploads write: only the server's OAuth routes and
-- the token check read and change them.

-- Clients that registered themselves (RFC 7591). No secret: every client is public and proves itself with PKCE.
-- Clients that name themselves by a metadata document's URL aren't stored: their document is fetched and kept in memory.
CREATE TABLE app.oauth_client (
  id            text PRIMARY KEY CHECK (id ~ '^cli_[A-Za-z0-9_-]{16,64}$'),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND name = btrim(name)),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  -- Where it registered from, for the per-address limit: an IPv4 address, or an IPv6 address's /64.
  registered_from text NOT NULL CHECK (length(registered_from) BETWEEN 1 AND 64),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_client_from ON app.oauth_client (registered_from, created_at);
CREATE INDEX oauth_client_created ON app.oauth_client (created_at);

-- A connection is a token with a client and no secret of its own: its access and refresh tokens are below.
ALTER TABLE app.api_token
  ADD COLUMN client_kind text CHECK (client_kind IN ('metadata', 'registered')),
  ADD COLUMN client_id text CHECK (length(client_id) BETWEEN 1 AND 2000),
  -- A registered client is deleted only once no token row names it (pruneClients), so this never cascades.
  ADD COLUMN registered_client text REFERENCES app.oauth_client (id),
  ALTER COLUMN hash DROP NOT NULL,
  ALTER COLUMN prefix DROP NOT NULL,
  -- COALESCE: a comparison with a null is null, and a CHECK that's null passes.
  ADD CONSTRAINT api_token_kind CHECK (COALESCE(
    (client_kind IS NULL AND client_id IS NULL AND registered_client IS NULL AND hash IS NOT NULL AND prefix IS NOT NULL)
    OR (client_kind = 'metadata' AND client_id ~ '^https://' AND registered_client IS NULL AND hash IS NULL AND prefix IS NULL AND expires_at IS NOT NULL)
    OR (client_kind = 'registered' AND client_id = registered_client AND hash IS NULL AND prefix IS NULL AND expires_at IS NOT NULL),
    false
  ));
CREATE INDEX api_token_registered ON app.api_token (registered_client) WHERE registered_client IS NOT NULL;

-- An approval waiting to be redeemed: what the person chose, bound to the client, the redirect and the PKCE challenge.
-- Good for 60 seconds and once. `connection` is the token it made, so a second use can end it.
CREATE TABLE app.oauth_code (
  hash           bytea PRIMARY KEY CHECK (length(hash) = 32),
  client_kind    text NOT NULL CHECK (client_kind IN ('metadata', 'registered')),
  client_id      text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 2000),
  client_name    text NOT NULL CHECK (length(client_name) BETWEEN 1 AND 100),
  redirect_uri   text NOT NULL CHECK (length(redirect_uri) BETWEEN 1 AND 2000),
  -- Whether the request named it: then the token request must too (RFC 6749 §4.1.3).
  redirect_sent  boolean NOT NULL,
  challenge      text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  workspace_id   text NOT NULL REFERENCES app.workspace (id) ON DELETE CASCADE,
  user_id        text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  level          text NOT NULL CHECK (level IN ('read', 'write', 'trash')),
  expires_in_days integer NOT NULL CHECK (expires_in_days IN (7, 30, 90, 365)),
  created_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL CHECK (expires_at > created_at),
  used_at        timestamptz,
  connection     text REFERENCES app.api_token (id) ON DELETE CASCADE,
  CHECK ((used_at IS NULL) = (connection IS NULL))
);
CREATE INDEX oauth_code_expires ON app.oauth_code (expires_at);

-- A connection's access token (an hour) and refresh token (30 days, never past the connection). A refresh makes a new
-- row and marks the old one `rotated_at`; `replaced` is the row that took its place.
CREATE TABLE app.oauth_grant_token (
  id              text PRIMARY KEY CHECK (id ~ '^ogt_[A-Za-z0-9_-]{16,64}$'),
  connection      text NOT NULL REFERENCES app.api_token (id) ON DELETE CASCADE,
  access_hash     bytea NOT NULL UNIQUE CHECK (length(access_hash) = 32),
  access_expires  timestamptz NOT NULL,
  refresh_hash    bytea NOT NULL UNIQUE CHECK (length(refresh_hash) = 32),
  refresh_expires timestamptz NOT NULL,
  created_at      timestamptz NOT NULL,
  rotated_at      timestamptz,
  replaced        text REFERENCES app.oauth_grant_token (id) ON DELETE SET NULL
);
CREATE INDEX oauth_grant_token_connection ON app.oauth_grant_token (connection);
CREATE INDEX oauth_grant_token_expires ON app.oauth_grant_token (refresh_expires);
