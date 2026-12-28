# 0090: Managed AI on the invoice

- Status: accepted
- Date: 2026-12-16
- Evidence: `apps/server/src/stripe/ai-billing.ts` and its tests; `packages/db/migrations/0037_ai_billed.sql`; `apps/server/src/ai/meter.ts` (`payer`, pools), `ai/settings.ts` (`payerOf`, `serverCapOf`), `ai/route.ts` (the paid caps); `apps/server/src/stripe/webhook.ts` (`invoice.created`), `billing.ts` (the nightly check); `apps/server/src/plans/route.ts` (`billing.ai`); `apps/web/src/workspace/PlanScreen.tsx`, `apps/web/src/ai/AiScreen.tsx`; `deploy/sign-in.md`
- Plan: [M7](../design/m7-beta.md#managed-ai-on-the-invoice), "Managed AI on the invoice", PR 3; questions 3 and 13. Builds on [decision 0089](0089-stripe.md) (Stripe) and [decision 0079](0079-ai-settings-metering-endpoints.md) (metering).

## Context

M6's meter already charges managed AI at the provider's list price plus 10%, per request, in `app.ai_usage`, and holds it to caps before the money is spent. M7 bills paying workspaces for it on the same monthly invoice as their plan, keeps comped partners free up to the server's cap during the beta (question 3), and caps what a paying workspace can run up (question 13: $50 unless its admins set a limit, $500 at most).

## Decision

- **Who pays is settled per request, when it is reserved:** `ai_usage.payer` is `customer` for managed AI in a workspace paying through Stripe (a live subscription: active, trialing or past due), `us` for other managed AI (comped workspaces, plans set by hand), `none` for the workspace's own key or endpoint. A check ties it to the mode, and the column has no default, so no insert can leave a managed request unbilled by accident. Earlier rows became `us` or `none`. This departs from the design's "comped months marked in the ledger as not billed": a workspace can change between comped and paid mid-month, and marking the request says both which cap it counted against and who is billed, without splitting a month by dates.
- **Caps by payer:**
  - `customer`: the admins' monthly limit, or `AI_PAID_DEFAULT_CAP` ($50) without one, never above `AI_PAID_MAX_CAP` ($500). Saving more is refused for a paying workspace, and a larger limit saved while comped is clamped. While a payment is failing (`past_due`), the limit is the default at most, so a card that doesn't pay can't run up more during Stripe's retries; the plan itself stays, as the design says. Counted over the month's `customer` requests only.
  - `us`: `AI_WORKSPACE_MONTHLY_CAP` ($10) over the month's `us` requests, as before.
  - The admins' own limit still counts every mode, and the person's day limit and the per-answer limit are unchanged.
  - Budgets: `AI_MONTHLY_BUDGET` counts every managed request, billed or not, since it protects the provider account's limits. The new `AI_COMP_MONTHLY_BUDGET` counts `us` requests only, so partners we pay for can't use up what paying workspaces need. `app.ai_month_total` has a row per month and pool (`all`, `us`). This month's `us` row was filled in by the migration, and settling a request upserts its rows.
  - Not adopted: allowing limits above $50 only after a first paid renewal. The review suggested it against stolen cards; it changes the approved design, so it waits for a decision.
- **The ledger, `app.ai_billed`:** one row per workspace, month and invoice, with the micro-dollars, the cents (rounded once, half up), the invoice, and the line's id once Stripe has it. Each request points at its row (`ai_usage.billed_id`), so a request is billed once. This departs from the design's "one row per workspace and month, unique": a month split by a resubscription bills each part once, as its own row, each rounded on its own.
- **Each step commits on its own, under the workspace's billing lock:**
  1. The ledger row and its requests, in one transaction. The requests are marked by the statement that sums them (`UPDATE … RETURNING`), so what is marked is what is counted, even while other requests settle.
  2. The line in Stripe, unless one carrying the row's id in its metadata is already on the invoice. Stripe forgets idempotency keys after about a day, so the metadata, not the key, is what prevents a second line. The key (`ai-billed:<row>:<invoice>`) covers a retry within the day.
  3. The line's id on the row.

  A run that stops anywhere is finished by the next one. Within a server, runs for a customer go one at a time.
- **No pending invoice items, ever.** A line always goes on a named draft invoice. Stripe adds pending items to whatever invoice comes next, a portal upgrade's proration included, which would break "renewals only" and the ledger's invoice. A renewal finalized before its line went on gives its ledger row back, and the requests wait for the next invoice.
- **Renewals:** at `invoice.created` with `billing_reason = subscription_cycle`, read again from Stripe, while it is a draft: a line for each month that ended more than a day ago (its reservations settle within fifteen minutes). First invoices, prorations, thresholds and our own invoices get nothing. The webhook answers after the lines are added: a failure answers 500, Stripe holds the draft (up to 72 hours) and sends the event again.
- **Lines:** "Managed AI, December 2026: $4.12 (provider list price $3.75 + 10%)", for the calendar month as the period, in the invoice's currency, `discountable: false` so a coupon can't take it below cost. The list price is worked back from the amount (`round(cents × 10 / 11)`), since a reservation charged in full has no list price of its own; it can differ by a cent from the sum of each request's.
- **The final invoice comes from the nightly check, not the cancellation event:** for a customer with no live subscription and requests not yet billed, once the meter has charged every reservation older than ten minutes and none is still open. It finds our draft (metadata `flat_ai_final`) or makes one (`auto_advance: false`, pending items excluded), puts a line per month on it, the month in progress included, then finalizes and charges it. Checkout saves the card on the subscription, not the customer, so the invoice charges the card of the customer's latest subscription that has one. A declined charge, or no card to charge, alerts the operator and follows Stripe's reminders. Under $0.50, Stripe's smallest charge, it is waived: the ledger row says `waived`, and no invoice is made. A workspace comped after its subscription lapsed still gets its final invoice, since the customer comes from `app.billing_customer`. Resubscribing before the night leaves the requests for the new subscription's renewals.
- **The nightly catch-up:** rows without their line are finished while their invoice is a draft, found in Stripe if the line went on, or given back if the invoice was finalized or deleted without it.
- **Records outlive workspaces:** deleting a workspace leaves its ledger rows, without the workspace (`ON DELETE SET NULL`), and the nightly check still finishes their lines and final invoices, found by customer. Its requests not yet billed go with it (`ai_usage` cascades), so PR 4 must put them on a final invoice, or waive them, before it deletes. PR 4's purge must leave the ledger too. The sweep keeps a paying workspace's requests past 13 months while they're unbilled.
- **What people see:** the plan screen shows owners and admins managed AI this month, and what isn't billed yet ("billed at cost plus 10%, a line for each month on the first renewal invoice after the month ends"; for a comped workspace, "which we pay for"). The AI screen says a paying workspace's limit is billed, and the most it can be.

## Consequences

- The restricted key needs Write on Invoices and Invoice items as well.
- `invoice.created` must stay on the webhook endpoint.
- Usage lags a month: the month in progress, and one that ended less than a day before a renewal, go on the next renewal. A subscription renewing on the 1st bills a month about a month after it ends.
- Two server processes would serialize through the billing lock, not the in-process queue, and the metadata check still prevents a second line.
- The by-hand run in Stripe's test mode with a test clock (a renewal with a line, a cancellation with its final invoice) stays on the acceptance list.
- Stripe Tax (question 9) would need a tax code on the lines.
