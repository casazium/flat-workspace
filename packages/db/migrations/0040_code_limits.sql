-- Sign-in codes counted per address and client (M7 PR 6e; docs/design/m7-6e-codes.md; decision 0095).

-- What was counted: a code asked for, a wrong code tried, or a code mailed. `client_hash` is an HMAC of the client (its
-- IPv4 address or IPv6 /48), keyed from AUTH_SECRET, as `email_hash` now is of the address, and `code_hash` of a mailed
-- code, so a mail of a code already sent this hour is known as one sent again. Rows from before this have no client and
-- an unkeyed hash, and are gone within the hour, as every row is.
ALTER TABLE app.code_request
  ADD COLUMN client_hash text CHECK (client_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN code_hash text CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN kind text NOT NULL DEFAULT 'request' CHECK (kind IN ('request', 'guess', 'mail'));

DROP INDEX app.code_request_email;
CREATE INDEX code_request_email ON app.code_request (email_hash, kind, requested_at);
