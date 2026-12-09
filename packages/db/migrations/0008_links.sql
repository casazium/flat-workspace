-- Read-only links reach members' devices (docs/design/m2-sync.md, "Read-only links"; M2 PR 12a). Owners, admins and
-- members see the links of their workspace's pages, with who made each and whether it was revoked, so the share
-- dialog and the workspace's list of links can show them. Guests see none.
--
-- A link's token hash moves to a table of its own that is never published, so it is never copied into PowerSync's
-- storage or onto a device. A column list on the publication and column grants would not do: PowerSync's first copy
-- of a table reads `SELECT *`. No link can have been made before this migration, so there is little to move.

CREATE TABLE app.page_link_token (
  link_id    text PRIMARY KEY REFERENCES app.page_link (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$')
);
INSERT INTO app.page_link_token (link_id, token_hash) SELECT id, token_hash FROM app.page_link;
ALTER TABLE app.page_link DROP COLUMN token_hash;

ALTER PUBLICATION powersync ADD TABLE app.page_link;
GRANT SELECT ON app.page_link TO powersync_role;
