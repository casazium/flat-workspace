-- A Private import's re-import records are its importer's own (decision 0110).
--
-- Records were kept under the workspace and the export's name alone, so two members importing exports with the same
-- name shared them, even when one import went into someone's Private section. A Private import's records now live
-- under a key of their own: the name, then "private" and the owner, separated by U+001F, which a name can't hold.
-- Records already kept for Private pages move to that key; their database rows follow them.

ALTER TABLE app.import_row DROP CONSTRAINT import_row_workspace_id_source_key_path_fkey;
ALTER TABLE app.import_row ADD CONSTRAINT import_row_workspace_id_source_key_path_fkey
  FOREIGN KEY (workspace_id, source_key, path) REFERENCES app.import_item (workspace_id, source_key, path) ON DELETE CASCADE ON UPDATE CASCADE;

UPDATE app.import_item i SET source_key = i.source_key || chr(31) || 'private' || chr(31) || p.owner_id
  FROM app.page p
  WHERE p.id = i.page_id AND p.scope = 'private' AND p.owner_id IS NOT NULL AND position(chr(31) IN i.source_key) = 0;
