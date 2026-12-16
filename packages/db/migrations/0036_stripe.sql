-- Paying through Stripe (M7 PR 2; docs/design/m7-beta.md, "Paying: Stripe Checkout and the customer portal"; decision
-- 0089). Stripe keeps the subscription; these tables keep which Stripe customer is which workspace, which events have
-- been handled, and the subscription a workspace's plan came from. None is in the powersync publication.

-- A workspace's Stripe customer, made by our server before its first Checkout and stored before anything else is asked
-- of Stripe, so every event can be mapped to its workspace through our own ids, never through metadata alone. A comped
-- or Free workspace can have one: it began a Checkout, or paid once.
CREATE TABLE app.billing_customer (
  workspace_id text PRIMARY KEY REFERENCES app.workspace (id) ON DELETE CASCADE,
  customer_id  text NOT NULL UNIQUE CHECK (customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The subscription a Stripe plan comes from. A Stripe row can be on Free: its subscription was cancelled, went unpaid or
-- was never paid. It keeps its status, and nothing is deleted; buying again restores the plan.
ALTER TABLE app.workspace_plan ADD COLUMN subscription_id text CHECK (subscription_id IS NULL OR subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$');
ALTER TABLE app.workspace_plan ADD COLUMN cancel_at_period_end boolean NOT NULL DEFAULT false;
ALTER TABLE app.workspace_plan DROP CONSTRAINT workspace_plan_check;
ALTER TABLE app.workspace_plan ADD CONSTRAINT workspace_plan_free_source CHECK (source <> 'free' OR plan = 'free');
ALTER TABLE app.workspace_plan ADD CONSTRAINT workspace_plan_comped_paid CHECK (source <> 'comped' OR plan <> 'free');
ALTER TABLE app.workspace_plan ADD CONSTRAINT workspace_plan_subscription CHECK ((source = 'stripe') = (subscription_id IS NOT NULL));
ALTER TABLE app.workspace_plan ADD CONSTRAINT workspace_plan_cancelling CHECK (source = 'stripe' OR NOT cancel_at_period_end);

-- Stripe events seen, by Stripe's id. `done_at` is set only once an event's work succeeded, so a repeat of a done event
-- does nothing and a failed one runs again when Stripe retries it. Done rows go after 30 days: Stripe stops retrying
-- after three.
CREATE TABLE app.stripe_event (
  id          text PRIMARY KEY CHECK (id ~ '^evt_[A-Za-z0-9]{1,250}$'),
  type        text NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  received_at timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz
);
CREATE INDEX stripe_event_done ON app.stripe_event (done_at) WHERE done_at IS NOT NULL;

-- Two more plan notices: a payment that failed (`past_due`, cleared once paid), and a comp that ends within 14 days
-- (`comp_end:<the day it ends>`, so a comp extended to a new day is told again).
ALTER TABLE app.plan_notice DROP CONSTRAINT plan_notice_about_check;
ALTER TABLE app.plan_notice ADD CONSTRAINT plan_notice_about_check CHECK (about ~ '^(members|storage|ai|fair_use|past_due|(history|comp_end):[0-9]{4}-[0-9]{2}-[0-9]{2})$');
