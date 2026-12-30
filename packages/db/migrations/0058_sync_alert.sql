-- The operator is also told when row sync stops moving (decision 0186), once however many servers look:
-- 'sync' says when it may be told next, and 'sync-open' is there while they know of a stop and not of its end.
ALTER TABLE meta.mail_alert DROP CONSTRAINT mail_alert_about_check;
ALTER TABLE meta.mail_alert ADD CONSTRAINT mail_alert_about_check CHECK (about IN ('near', 'held', 'reached', 'refused', 'sync', 'sync-open'));
