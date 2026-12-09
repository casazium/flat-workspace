-- When each read-only link was last opened (M2 PR 12b), for the workspace's list of links (12d). It is written when a
-- link's token is traded for a sync token, at most once an hour per link: the row is synced to every member's
-- device, so a busy link mustn't change it on every view.
ALTER TABLE app.page_link ADD COLUMN last_viewed_at timestamptz;
