-- Codes mailed to people joining by invite, counted per client across addresses (decision 0112): one client may have
-- codes mailed to at most so many addresses without an account an hour. Each such address is a row of kind 'invitee'
-- with its client; the count reads a client's rows, so they're indexed by client.
ALTER TABLE app.code_request DROP CONSTRAINT code_request_kind_check;
ALTER TABLE app.code_request ADD CONSTRAINT code_request_kind_check CHECK (kind IN ('request', 'guess', 'mail', 'invitee'));
CREATE INDEX code_request_client ON app.code_request (client_hash, kind, requested_at) WHERE client_hash IS NOT NULL;
