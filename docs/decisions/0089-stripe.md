# 0089: Paying through Stripe

- Status: accepted
- Date: 2026-12-16
- Evidence: `apps/server/src/stripe/` (`api.ts`, `billing.ts`, `webhook.ts`, `stand-in.ts`, and their tests); `packages/db/migrations/0036_stripe.sql`; `apps/server/src/plans/` (`setPlan`, `planNotices`, the routes); `apps/server/src/admin/admin.ts` (`checkout`, `stripe-setup`); `apps/server/src/config.ts`; `apps/web/src/workspace/PlanScreen.tsx`, `Inbox.tsx`; `apps/web/e2e/billing.spec.ts`, `stripe-stand-in.ts`; `deploy/sign-in.md`, "Stripe: payments"
- Plan: [M7](../design/m7-beta.md#paying-stripe-checkout-and-the-customer-portal), "Paying: Stripe Checkout and the customer portal", PR 2. Research: [Stripe](../research/m7/stripe.md)

## Context

PR 1 ([decision 0088](0088-plans-and-limits.md)) gave every workspace a plan and held it to its limits, but only the operator could change a plan. M7 sells Starter and Team by card, with Business by a link we send (question 1), and comps partners for 12 months (question 2), with an email before a comp ends.

## Decision

- **Dependency: `stripe` 23.3.0,** pinned exactly, MIT, with no runtime dependencies (checked in the npm registry and its LICENSE; `pnpm license-audit` passes). The client pins API version `2026-11-18.endive`, the version this release was built for. A new major is an API upgrade and gets its own record. Requests time out after 10 s, with two retries.
- **Snapshot events, re-fetched,** not thin events. PR 3 adds managed AI to renewal invoices at `invoice.created`, while the invoice is a draft. Whether a thin `invoice.created` holds finalization the same way is unconfirmed (research section 4). And because we re-fetch on every event anyway, thin events would add nothing.
- **Hosted Checkout by redirect and the hosted customer portal.** No card field and no Stripe script is on our pages (SAQ A). Since the redirect is a top-level navigation, the CSP needs no change.
- **One product per paid plan, each with one monthly price,** found by lookup key `flat_<plan>_monthly`. Each price also carries its plan in its metadata, and a subscription's plan is read from that first. So subscribers on an older price keep their plan after a newer price takes the lookup key over. This departs from the design's "one product". A portal configuration can't offer two prices of the same product and interval, so with one product the portal couldn't switch between Starter and Team. `admin stripe-setup` makes the products, the prices and the portal's settings from the plans module, and is safe to run again:
  - The portal switches between Starter and Team. Upgrades are charged at once (`always_invoice`).
  - Downgrades and cancellations wait for the period's end. There is no pausing.
  - Business has a price but isn't in the portal.
  - A changed amount makes a new price that takes over the lookup key (`transfer_lookup_key`), and leaves those already on the old price where they are.
- **The customer comes first.** A workspace has one Stripe customer, made by our server with the workspace's id in its metadata and an idempotency key. Its id is stored in `app.billing_customer`, and that is committed before any Checkout is made. So a customer Stripe holds is always one we can map, and an abandoned Checkout leaves no stray customer.
- **A live subscription** is one whose status is `active`, `trialing` or `past_due`. One definition (`LIVE_STATUSES`) is used for:
  - refusing a second Checkout, so a paying workspace goes to the portal;
  - choosing a workspace's subscription;
  - finding duplicates;
  - refusing a hand-set plan.

  `incomplete` is Free until paid, and Stripe expires it after 23 hours.
- **Checkout:** for owners, Starter or Team from the plan screen; any paid plan from `admin checkout <workspace> <plan>`. A workspace that already pays moves to Business by changing its subscription's price in Stripe's dashboard, since the portal doesn't offer Business; `admin checkout` says so.
  - It is refused when Stripe, not our row (which lags the webhook), shows a live subscription.
  - Every open session of the customer is expired first. A session that completed meanwhile is caught by the subscription check, and failing that, by the duplicate rule below.
  - Sessions use `billing_mode=flexible` and collect a billing address, so Stripe Tax can be turned on later (question 9).
- **Syncing a customer** is the one thing both the webhook and the nightly check do.
  - It reads the customer's subscriptions from Stripe and writes the plan they give: the newest live one's plan from its lookup key, or Free.
  - With nothing live, it writes only over a Stripe row naming that subscription, no row, or a Free row. Never over a comp: a workspace comped after its subscription lapsed keeps its comp.
  - A price that names no plan, in its metadata or its lookup key, leaves the plan as it was and alerts the operator. Alerts go out after the transaction, so a slow email never holds a lock.
  - It writes `app.workspace_plan` with the status, the period's end, `cancel_at_period_end` (or `cancel_at` set) and the subscription id.
  - It logs to `app.workspace_plan_change` only when the plan or its source changes (`made_by` `stripe`, or `check` for the nightly run), since history is kept by that log.
  - Payloads are never trusted for state, so events arriving in any order end in Stripe's current state.
- **Locks.** A sync or a Checkout holds the workspace's **billing lock** (a transaction-level advisory lock) for its Stripe calls and its write. The access lock that joins and uploads take is held only for the final write, after every Stripe call. This departs from the design's "under the workspace lock": a slow Stripe must never hold up joins.
  - Within one server, calls for one customer coalesce. A burst of five events for one Checkout holds one connection, and the run they share starts after they arrived. A run an event shares with the nightly check is logged as the event's (`stripe`).
- **A second live subscription** is resolved by keeping the newest.
  - One made within 24 hours of it (two Checkouts at once) is refunded in full and then cancelled without proration.
  - An older one that ran on its own is cancelled with its unused time credited, and isn't refunded.
  - The refund comes first and is safe to repeat: what was refunded already, by us or by hand, is subtracted, and each refund has its own idempotency key. A run that fails halfway finishes next time.
  - The operator is alerted either way.
- **The webhook,** at `POST /api/stripe/webhook`, runs in its own scope:
  - JSON is read as raw bytes, up to 1 MB, and the route is outside the per-address rate limits.
  - The signature (`constructEvent`, default 300 s tolerance) and the event's mode are checked before any database read.
  - The work is done before the answer. An error answers 500, so Stripe retries.
  - `app.stripe_event` marks an event done only after its work succeeds, so a repeat does nothing and a failed one runs again. Done rows are pruned after 30 days.
  - `checkout.session.completed` (subscriptions only), `customer.subscription.*`, `invoice.paid` and `invoice.payment_failed` sync the event's customer.
  - `invoice.created` puts managed AI on renewal invoices ([decision 0090](0090-ai-on-the-invoice.md)).
- **What each status means:** `active` and `trialing` give the plan. `past_due` gives the plan with a notice to owners and admins (`past_due`, cleared once paid). Anything else is Free's limits, with nothing deleted.
- **The nightly check** syncs every customer in `app.billing_customer`, first in the nightly chain, each on its own. So a lost webhook is mended within a day. Each correction is logged.
- **Comps ending:** 14 days before `comped_until`, owners and admins get a `comp_end:<last free day>:<plan>` notice, and owners an email, once for each end. The plan screen offers to pay for the same plan, and warns that buying a smaller one ends the comp at once.
- **The plan screen:**
  - owners: Upgrade buttons (prices from the plans module) when nothing is live, and Manage billing once there's a customer;
  - everyone who sees it: the status in words (renews, cancelling, past due, ended);
  - admins: no buttons.
  - Back from Checkout (`/plan?checkout=done`), it reads the plan again up to five times, two seconds apart, until the webhook has changed it. After that it says to reload in a minute. It drops the query from the address, so a reload doesn't claim a fresh payment.
- **Settings:** `STRIPE_SECRET_KEY` (secret or restricted, test or live) and `STRIPE_WEBHOOK_SECRET`, both or neither; neither leaves billing off. `BILLING_ALERT_EMAIL` is optional.
  - `STRIPE_URL` is for the tests' stand-in only. It is refused in production, and with any live key.
- **Tests run offline against a stand-in,** not an in-memory fake as the design said. `stand-in.ts` is a small HTTP server answering the calls we make as Stripe's API reference describes. It signs events exactly as Stripe does, and offers Checkout and portal pages for e2e. Server tests drive the real SDK and our wrapper against it, so the SDK's request shapes, our wrapper and our logic are all exercised.
  - Webhook tests also sign with the SDK's `generateTestHeaderString`.
  - Mutation checks covered twelve guards, and each made the tests fail: the signature, the mode, refunds repeated, comps overwritten, coalescing, the race window, a second purchase, open sessions kept, repeats reprocessed, failures acknowledged, an unknown price and the plan read from a price's metadata.

## Consequences

- An owner can buy, change and cancel without us. We comp with `admin plan` as before. A workspace paying through Stripe is changed in Stripe, not by hand, unless its subscription has lapsed.
- Staging needs a Stripe sandbox, a restricted test key, the webhook endpoint and `admin stripe-setup` before its plan screen sells anything (`deploy/sign-in.md`). Until then billing is off and nothing changes for partners.
- The restricted key needs Write on Refunds, for the duplicate rule. This is more than the research's "minimal set".
- Stripe sends receipts, failed-payment emails and reminders. We send only the comp-ending email.
- `invoice.created` must stay on the endpoint: if it isn't answered, Stripe holds renewal invoices for up to 72 hours. PR 3 gave it work (decision 0090).
- PR 4 (deleting a workspace) cancels the subscription with a final invoice first. `app.stripe_event` is account-level (it has no workspace) and is pruned by age.
- Known gaps, accepted for the beta:
  - Dashboard-set `pause_collection` isn't read: the plan stays while Stripe collects nothing. We offer no pausing.
  - Two server processes don't share the coalescing, only the lock.
  - A customer made outside our server is logged and ignored.
  - A server caches price ids for 10 minutes, so after `admin stripe-setup` makes a new price, a running server sells the old one until then, or until it restarts.
