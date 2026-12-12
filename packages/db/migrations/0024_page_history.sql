-- Page history people can read and restore (M5 PR 4; docs/design/m5-comments.md, "Page history"; decision 0068). The
-- page service has kept versions since 0001; now each says what it is, the page's title then, and who had edited.
ALTER TABLE page_bodies.page_history
  ADD COLUMN id      text NOT NULL DEFAULT gen_random_uuid()::text UNIQUE,
  -- `edits`: kept while people were editing. The others are the page just before something replaced it.
  ADD COLUMN kind    text NOT NULL DEFAULT 'edits' CHECK (kind IN ('edits', 'restore', 'import', 'repair')),
  -- Null: from before titles were kept.
  ADD COLUMN title   text,
  -- Who had edited since the version before, oldest account first; empty when nobody is known.
  ADD COLUMN authors text[] NOT NULL DEFAULT '{}';
UPDATE page_bodies.page_history SET kind = 'repair' WHERE repaired;
ALTER TABLE page_bodies.page_history DROP COLUMN repaired;
CREATE INDEX page_history_expiry ON page_bodies.page_history (expires_at);

-- Who edited the stored snapshot since the last version, when the snapshot itself is in no version yet; null when it is.
-- A page left alone in that state gets it kept as a version before its next edits replace it.
ALTER TABLE page_bodies.page_body
  ADD COLUMN unkept_authors text[] DEFAULT '{}',
  ADD COLUMN unkept_title   text,
  -- Updates up to this one are counted in a version's authors.
  ADD COLUMN credited_seq   bigint NOT NULL DEFAULT 0;
-- Pages whose last compaction also kept a version: nothing is owed for them.
UPDATE page_bodies.page_body b SET unkept_authors = NULL
 WHERE EXISTS (SELECT 1 FROM page_bodies.page_history h WHERE h.page_id = b.page_id AND h.kind = 'edits' AND h.snapshot = b.snapshot);
