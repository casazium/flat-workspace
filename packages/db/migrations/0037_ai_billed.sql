-- Managed AI on the invoice (M7 PR 3; docs/design/m7-beta.md, "Managed AI on the invoice"; decision 0090). Who pays
-- for each request is settled when it is reserved; the ledger says what has gone on which Stripe invoice. None of this
-- is in the powersync publication.

-- Who pays for a request: `customer`, a workspace paying through Stripe, billed at cost plus 10% on its invoice; `us`,
-- managed AI we pay for (comped workspaces, and plans set by hand); `none`, the workspace's own key or endpoint. The
-- request counts against the caps and budget of whoever pays. Every request before this migration was ours.
ALTER TABLE app.ai_usage ADD COLUMN payer text CHECK (payer IN ('none', 'us', 'customer'));
UPDATE app.ai_usage SET payer = CASE WHEN mode = 'managed' THEN 'us' ELSE 'none' END;
ALTER TABLE app.ai_usage ALTER COLUMN payer SET NOT NULL;
ALTER TABLE app.ai_usage ADD CONSTRAINT ai_usage_payer CHECK ((mode = 'managed') = (payer <> 'none'));

-- What has gone on an invoice: one row per workspace, month and invoice, made before its line is added to Stripe and
-- marked with the line's id after, so a run that stops halfway is finished without a second line. The requests it
-- covers point at it (`ai_usage.billed_id`), so each request is billed once, even in a month split by a resubscription.
-- `kind`: `renewal`, a line on a subscription's renewal invoice; `final`, on the invoice made when a subscription ended;
-- `waived`, a final amount under Stripe's smallest charge, not billed. `cents` is `micros` rounded once, half up.
-- `finalized_at`: when a final invoice was finalized and charged. A billing record outlives its workspace: deleting the
-- workspace leaves the row, without the workspace.
CREATE TABLE app.ai_billed (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id text REFERENCES app.workspace (id) ON DELETE SET NULL,
  customer_id  text NOT NULL CHECK (customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  month        date NOT NULL CHECK (extract(day FROM month) = 1),
  kind         text NOT NULL CHECK (kind IN ('renewal', 'final', 'waived')),
  micros       bigint NOT NULL CHECK (micros >= 0),
  cents        integer NOT NULL CHECK (cents >= 0),
  invoice_id   text CHECK (invoice_id ~ '^in_[A-Za-z0-9]{1,250}$'),
  item_id      text CHECK (item_id ~ '^ii_[A-Za-z0-9]{1,250}$'),
  made_at      timestamptz NOT NULL DEFAULT now(),
  billed_at    timestamptz,
  finalized_at timestamptz,
  CHECK ((kind = 'waived') = (invoice_id IS NULL)),
  CHECK (kind <> 'waived' OR item_id IS NULL),
  CHECK ((item_id IS NULL) = (billed_at IS NULL)),
  CHECK (kind = 'final' OR finalized_at IS NULL)
);
CREATE UNIQUE INDEX ai_billed_invoice_month ON app.ai_billed (workspace_id, month, invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX ai_billed_unfinished ON app.ai_billed (customer_id) WHERE (item_id IS NULL AND cents > 0 AND kind <> 'waived') OR (kind = 'final' AND finalized_at IS NULL);

ALTER TABLE app.ai_usage ADD COLUMN billed_id bigint REFERENCES app.ai_billed (id) ON DELETE SET NULL;
CREATE INDEX ai_usage_unbilled ON app.ai_usage (workspace_id, month) WHERE payer = 'customer' AND billed_id IS NULL;
CREATE INDEX ai_usage_billed ON app.ai_usage (billed_id) WHERE billed_id IS NOT NULL;

-- The server-wide totals by pool: `all`, every managed request, for AI_MONTHLY_BUDGET; `us`, the managed requests we
-- pay for, for AI_COMP_MONTHLY_BUDGET. This month's `us` row starts from what is already there.
ALTER TABLE app.ai_month_total ADD COLUMN pool text NOT NULL DEFAULT 'all' CHECK (pool IN ('all', 'us'));
ALTER TABLE app.ai_month_total ALTER COLUMN pool DROP DEFAULT;
ALTER TABLE app.ai_month_total DROP CONSTRAINT ai_month_total_pkey;
ALTER TABLE app.ai_month_total ADD PRIMARY KEY (month, pool);
INSERT INTO app.ai_month_total (month, pool, micros)
  SELECT month, 'us', sum(coalesce(charged_micros, reserved_micros)) FROM app.ai_usage WHERE payer = 'us' GROUP BY month;
