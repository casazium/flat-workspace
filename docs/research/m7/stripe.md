# Stripe for flat per-workspace billing (M7 research)

Checked on 2026-12-15 against Stripe's own docs (docs.stripe.com), the stripe-node repository on GitHub and the npm registry. Every claim links to the page it came from. Items marked **Unconfirmed** could not be checked against a primary source.

This is research, not legal or tax advice.

## 1. stripe-node

- **Current version.** `stripe@23.3.0` is the npm `latest` tag. It was published 2026-12-08. Other tags: `public-preview` 23.3.0-beta.1, `private-preview` 23.4.0-alpha.1. Source: <https://registry.npmjs.org/stripe>.
- **License.** MIT. The npm metadata says `"license": "MIT"`. The repository's LICENSE file is the MIT text ("Copyright (C) 2013 Stripe, Inc."). GitHub also reports MIT. Sources: <https://github.com/stripe/stripe-node/blob/master/LICENSE>, <https://registry.npmjs.org/stripe/latest>.
- **Dependencies.** None at runtime. The `dependencies` object for 23.3.0 is empty. The only peer dependency is `@types/node >=20`, and it is marked optional. So there are no transitive runtime licenses to audit. Source: <https://registry.npmjs.org/stripe/latest>.
- **Node support.** `engines.node` is `>=20`. Stripe supports LTS Node versions 20+. Node 20 is listed as deprecated (support dropped September 2027). Node 22 support ends September 2028 and Node 24 in September 2029. We run Node 24, which is supported. Sources: <https://github.com/stripe/stripe-node#requirements>, <https://docs.stripe.com/sdks/versioning?lang=node>.
- **TypeScript.** Types ship in the package (`types: ./cjs/stripe.cjs.node.d.ts`, plus ESM types in `exports`). Import it as a default import. The types always describe the latest API version. Stripe warns that minor releases can add new type errors, such as new enum values. Source: <https://github.com/stripe/stripe-node#usage-with-typescript>.
- **API version pinning.** Each SDK release uses the API version current at its release. 23.3.0 pins `2026-11-18.endive` (see `src/apiVersion.ts`). You can override it with the `apiVersion` client option. Stripe now ships one breaking named release about twice a year. Monthly versions within one release have no breaking changes. A new breaking API version means a new SDK major. Sources: <https://github.com/stripe/stripe-node/blob/master/src/apiVersion.ts>, <https://docs.stripe.com/sdks/versioning?lang=node>, <https://docs.stripe.com/events/how-events-work#snapshot-event-versioning>.
- **Practical rule.** Pin an exact `stripe` version in `package.json`. Treat each major upgrade as an API upgrade with its own decision record.
- **Retries.** The SDK retries safe requests once by default (`maxNetworkRetries: 1`). It adds idempotency keys to those retries. Source: <https://github.com/stripe/stripe-node#network-retries>.

## 2. Checkout vs Elements vs other hosted pages (PCI scope)

- Stripe's PCI guide puts **Checkout and Elements under SAQ A**. Both "host all card data collection inputs within an iframe served from Stripe's domain". Sending raw card numbers to the API puts you in SAQ D. Source: <https://stripe.com/guides/pci-compliance>.
- The **hosted Checkout page** (redirect) keeps card fields off our pages entirely. Elements still runs Stripe.js inside our page. Stripe says to load Stripe.js only from js.stripe.com and never bundle or self-host it. Source: <https://docs.stripe.com/payments/online-payments>, Stripe search result for the Payment Element docs.
- **Stripe's recommendation.** The online payments page marks the Checkout "Full page" as **Recommended**. For subscriptions, Checkout "requires the least code". Stripe creates the Customer and Subscription for you. Sources: <https://docs.stripe.com/payments/online-payments>, <https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=checkout&ui=stripe-hosted>.
- The **customer portal** and **hosted invoice page** are also Stripe-hosted. The portal can't run inside an iframe. Source: <https://docs.stripe.com/customer-management#limitations>.
- **Unconfirmed:** how PCI DSS v4.0.1 script rules (6.4.3, 11.6.1) affect SAQ A for embedded iframes. Stripe's guide doesn't cover them and still links v3.2.1 SAQ files. With a full redirect to checkout.stripe.com, we have no payment page of our own to secure.
- CSP for redirect-only Checkout is small: `checkout.stripe.com` in connect/frame/script-src, plus `*.stripe.com` for images. Source: <https://docs.stripe.com/security/guide#content-security-policy>.

## 3. Customer portal

- **What customers can do.** Update billing info, including tax IDs. Update payment methods. Switch plans and change quantities. Pause and resume. Cancel now or at period end. View, pay and download invoices. Source: <https://docs.stripe.com/customer-management#features>.
- **Configuration** (Dashboard or API):
  - Switch plan, off by default. Update quantities, off by default.
  - Prorate updates, off by default. Charge prorations now or on the next invoice.
  - Manage downgrades: apply now (default) or at period end. Period-end changes attach a subscription schedule.
  - Promotion codes on plan changes, off by default.
  - Cancel, on by default. Cancellation reason, on by default. Retention coupons, off by default.
  - Billing fields to edit. Tax ID is off by default.
  - Invoice history, on by default.
  - Source: <https://docs.stripe.com/customer-management/configure-portal>.
- **Limits that matter to us:**
  - A subscription with **usage-based billing or multiple products** can be canceled in the portal but **not updated**. The same is true for Trial Offers API trials (legacy free trials are fine).
  - At most **10 products** per portal configuration for plan switching.
  - You can't offer two prices with the same product and interval in one configuration.
  - `past_due` and `unpaid` subscriptions show a "pay now" action instead of cancel or update.
  - Changes during a trial end the trial unless `trial_update_behavior=continue_trial` is set.
  - Sessions expire 5 minutes after creation if unused, otherwise 1 hour after last activity.
  - Source: <https://docs.stripe.com/customer-management#limitations>.
- If the portal allows cancel or plan changes, handle the matching subscription events. Source: <https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=checkout&ui=stripe-hosted>.

## 4. Webhooks

**Events to handle.** Stripe's minimum for Checkout subscriptions is `checkout.session.completed`, `invoice.paid` and `invoice.payment_failed`. Source: <https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=checkout&ui=stripe-hosted>. The fuller subscription list (<https://docs.stripe.com/billing/subscriptions/webhooks>) adds:

- `customer.subscription.created`, `.updated` (plan change, renewal, coupon), `.deleted` (ended), `.trial_will_end` (3 days before), `.paused`, `.resumed`.
- `invoice.created`. If we don't return 2xx, Stripe delays finalizing all auto-collected invoices for up to 72 hours.
- `invoice.finalized`, `invoice.finalization_failed` (for example a missing tax location), `invoice.payment_action_required` (3DS), `invoice.upcoming`.
- `customer.updated`, if we mirror customer fields.
- `charge.dispute.created`, `charge.refunded`, `radar.early_fraud_warning.created`.

After `invoice.paid`, retrieve the subscription and check it is `active` before extending access. Source: <https://docs.stripe.com/billing/subscriptions/webhooks#active-subscriptions>.

**Signature verification.**

- Call `stripe.webhooks.constructEvent(rawBody, sigHeader, secret)`. It must get the raw body exactly as received. A parsed JSON body fails. Source: <https://github.com/stripe/stripe-node#webhook-signing>.
- `constructEventAsync` exists for runtimes with async-only crypto. The default tolerance is 300 seconds (`DEFAULT_TOLERANCE: 300`). Stripe says never to pass a tolerance of 0, because it disables the check. Sources: <https://github.com/stripe/stripe-node/blob/master/src/Webhooks.ts>, <https://docs.stripe.com/webhooks#replay-attacks>.
- In Fastify, register a content-type parser with `parseAs: 'buffer'` scoped to the webhook route, so only that route sees raw bytes. This comes from Fastify's docs, not Stripe's: <https://fastify.dev/docs/latest/Reference/ContentTypeParser/>.
- The `Stripe-Signature` header can carry several `v1` signatures (during secret rotation) and unsigned debug entries. Only `v1` authenticates. Source: <https://docs.stripe.com/webhooks#verify-manually>.
- `generateTestHeaderString` makes signed test payloads offline. Source: <https://github.com/stripe/stripe-node#testing-webhook-signing>.

**Delivery behavior** (<https://docs.stripe.com/webhooks#event-delivery-behaviors>):

- Live mode retries for up to **3 days** with exponential backoff. Sandboxes retry 3 times over a few hours.
- Manual resend works for 15 days in the Dashboard and 30 days with the CLI.
- **Order isn't guaranteed.** Don't use `created` for ordering. It has one-second resolution.
- **Duplicates happen.** Log processed event IDs. Sometimes two separate events cover one change, so also key on `data.object.id` plus type.
- Return 2xx quickly and process from a queue. Redirects count as failures. Stripe recommends an IP allowlist as well as signatures.

**Fetch, don't trust.** The snapshot payload "can be stale by the time your application processes it". Fetch the latest object before acting. Source: <https://docs.stripe.com/events/how-events-work#snapshot-events>.

**Thin events and event destinations (2026).**

- Webhook endpoints are now "event destinations". There are up to 16 per account. They are created in Workbench or through `/v2/core/event_destinations`.
- Each destination picks **thin** or **snapshot** payloads. Stripe now recommends **thin** for new integrations. Thin events are unversioned, typed in the SDKs, and carry only the type and related object ID. You call `fetchRelatedObject()` to get the latest state.
- The thin catalog includes v1 billing events such as `v1.customer.subscription.updated`, `v1.customer.subscription.past_due`, `v1.invoice.paid` and `v1.checkout.session.completed`.
- stripe-node exposes `parseEventNotification` / `parseEventNotificationAsync` for thin events.
- Sources: <https://docs.stripe.com/events/how-events-work>, <https://docs.stripe.com/webhooks>, <https://docs.stripe.com/api/v2/core/events/event-types>, stripe-node `src/stripe.core.ts`.
- **Unconfirmed:** whether `invoice.created` as a thin event still controls the one-hour finalization hold the same way a snapshot endpoint does. The docs describe the hold for webhook endpoints in general.

## 5. Usage-based billing for AI (cost + 10%)

**Stripe's positioning has changed.** Metronome is now part of Stripe. Stripe calls it "the recommended starting point for all new integrations", including adding usage to flat subscriptions. Basic usage-based billing (Billing Meters) "remains fully supported". It also has fuller compatibility with Checkout and the Dashboard. Metronome's Checkout support is "Limited" and needs custom API calls. Sources: <https://docs.stripe.com/billing/subscriptions/usage-based>, <https://docs.stripe.com/billing/subscriptions/usage-based/compare-metronome>.

**Legacy usage records** are legacy. Stripe deprecated them in the SDKs as of the Basil API version. Stripe documents a raw-request workaround that pins a pre-Basil version. Don't build on them. Source: <https://docs.stripe.com/billing/subscriptions/usage-based-legacy>.

**Option A: Billing Meter plus metered price.**

- Create a meter with `default_aggregation.formula=sum`, `customer_mapping` (default key `stripe_customer_id`) and `value_settings` (default key `value`). A meter can't change after creation, except for its display name. Source: <https://docs.stripe.com/billing/subscriptions/usage-based/meters/configure>.
- Create a price with `recurring.usage_type=metered` and `recurring.meter`. Add it as a second subscription item. In Checkout, omit `quantity` for that line. Sources: <https://docs.stripe.com/api/prices/create>, <https://docs.stripe.com/api/checkout/sessions/create>.
- Send meter events to `/v1/billing/meter_events`. Values may be decimals. Timestamps must be within the past 35 days and no more than 5 minutes ahead. Report before the invoice finalizes, or the usage may never be billed.
- `identifier` is unique over a rolling window of at least 24 hours.
- The live rate limit is 1,000 calls per second per account, with one concurrent call per customer per meter. In a sandbox, meter calls count against the global limit.
- Cancel wrong events within 24 hours with meter event adjustments.
- Errors arrive asynchronously as thin events `v1.billing.meter.error_report_triggered` and `v1.billing.meter.no_meter_found`.
- Sources: <https://docs.stripe.com/billing/subscriptions/usage-based/recording-usage-api>, <https://docs.stripe.com/api/billing/meter-event/create>.
- Usage during a trial isn't billed. Source: <https://docs.stripe.com/billing/subscriptions/trials/free-trials#trials-with-usage-based-billing>.

**Option B: invoice items on the renewal invoice.**

- At renewal, Stripe creates a `draft` invoice and sends `invoice.created`. It waits about an hour before finalizing.
- Create an invoice item with the `invoice` parameter during that window, and it lands on that invoice. Without `invoice`, it becomes a pending item for the next invoice. Pass `subscription` to tie a pending item to one subscription.
- Up to 250 invoice items per invoice.
- If a subscription is canceled immediately, its pending items aren't billed unless you invoice them, for example with `invoice_now`.
- Source: <https://docs.stripe.com/billing/invoices/subscription#adding-draft-invoice-items>.

**Pros and cons for us.**

- Option A puts usage in Stripe: live previews, billing alerts, thresholds. But it adds a second item, and the **portal can't update subscriptions with usage-based items**. Plan switching would then have to move into our own UI. It also duplicates metering we already do in Postgres.
- Option B keeps one flat item, so portal plan switching keeps working. Postgres stays the only usage ledger. It costs one API call per workspace per month. But it depends on our webhook handling the one-hour draft window. A missed window pushes usage to the next invoice. A failing `invoice.created` handler delays all finalization by up to 72 hours. Stripe shows no usage until the invoice exists.
- Prorations never apply to usage-based billing. Source: <https://docs.stripe.com/billing/subscriptions/prorations#when-prorations-are-applied>.

**Expressing cost + 10%.**

- With meters, report raw provider cost and put the markup in the price. Prices accept `unit_amount_decimal` with up to 12 decimal places, in the smallest currency unit. If one unit is one micro-dollar of cost (0.0001 cents), cost + 10% is `unit_amount_decimal = "0.00011"` cents per unit. Alternatively, report marked-up cents and price at 1 cent per unit. Source: <https://docs.stripe.com/api/prices/create>.
- With invoice items, compute `round(cost_micro × 1.1 / 10,000)` cents ourselves. Show cost and markup on the line description, or as two lines.
- The spending cap stays our job either way. Stripe billing alerts and thresholds can notify or invoice early, but they don't block usage.

## 6. Trials, coupons, plan changes

**Trials.**

- `trial_period_days` or `trial_end` work in Checkout via `subscription_data`. The maximum is 730 days.
- `payment_method_collection=if_required` starts a trial with no card. Then `trial_settings.end_behavior.missing_payment_method` decides what happens at trial end: `cancel`, `pause` or `create_invoice`.
- Stripe now labels this a "legacy" path and recommends the newer Trial Offers. The portal can't update Trial Offer subscriptions, though.
- Source: <https://docs.stripe.com/billing/subscriptions/trials/free-trials>.

**Coupons and promotion codes.**

- Coupon `duration` is `once`, `repeating` (with `duration_in_months`) or `forever`. A coupon uses `percent_off` or `amount_off`, and `applies_to` can restrict it to products.
- Promotion codes are customer-facing codes that wrap a coupon. They can be limited to one customer, to first-time transactions, or by `max_redemptions` and `expires_at`.
- In Checkout, use `discounts[0][coupon]` for a back-end discount, or `allow_promotion_codes` to show a code box.
- Up to 20 discounts can apply. Proration lines can't be discounted further.
- For beta partners, "3 free months" is a 100% `repeating` coupon with `duration_in_months=3`, ideally `applies_to` the plan product only. A customer-restricted promotion code also works.
- Source: <https://docs.stripe.com/billing/subscriptions/coupons>.

**Upgrades and downgrades.**

- `proration_behavior` is `create_prorations` (default, settled on the next invoice), `always_invoice` (bill now) or `none`. Stripe prorates to the second.
- Preview changes with `invoices.createPreview` and pass the same `proration_date` on the update.
- `billing_mode=flexible` (API 2025-06-30.basil or later) fixes credit-proration edge cases. Stripe uses it in its current Checkout examples.
- Changes don't refund negative prorations automatically.
- Sources: <https://docs.stripe.com/billing/subscriptions/prorations>, <https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=checkout&ui=stripe-hosted>.

## 7. Taxes

- **How Stripe Tax works.** Set `automatic_tax[enabled]=true` on the Checkout Session. Stripe only calculates tax where you have an active registration. Elsewhere it returns zero.
- For existing customers, Checkout taxes on the saved address unless you set `billing_address_collection=required` with `customer_update[address]=auto`. `tax_id_collection[enabled]=true` collects business tax IDs.
- Products need a tax code. Stripe's own SaaS example uses `txcd_10103000`.
- Sources: <https://docs.stripe.com/tax/set-up>, <https://docs.stripe.com/tax/checkout/page>, <https://docs.stripe.com/api/checkout/sessions/create>.
- **Failure mode.** If an address is too vague, the invoice fails to finalize (`automatic_tax[status]=requires_location_inputs`) and can't be paid. The subscription stays active. Source: <https://docs.stripe.com/billing/subscriptions/webhooks#invoice-finalization-failure>.
- **Cost.** Pay-as-you-go is 0.5% per transaction for no-code integrations such as Checkout and Billing. API integrations pay 50¢ per transaction. Either fee applies only where you're registered. Tax Complete plans start at $90/month. Source: <https://stripe.com/tax/pricing>.
- **Do we need it at beta scale?** Stripe's guidance:
  - US obligations (economic nexus) come from per-state thresholds and time windows.
  - Threshold monitoring tracks Stripe-processed sales by customer location. It flags states where you might need to register. It doesn't cover your home state.
  - Stripe says it is "up to you to confirm" whether you must register.
  - Approach-threshold emails don't require opting in to Stripe Tax. Stripe may not send them at all below 10,000 USD of revenue in 12 months.
  - Some states count non-taxable sales toward their thresholds.
  - Source: <https://docs.stripe.com/tax/monitoring>.
  - At 10–20 teams paying $39–$249 a month, revenue is far below the 10,000 USD level where Stripe starts emailing. Home-state rules and SaaS taxability still apply and need an accountant's answer.
- **Merchant-of-record option.** Stripe Managed Payments makes Stripe the merchant of record for SaaS in 80+ countries. It covers tax, fraud, disputes and support. Limits:
  - It works only through Checkout or Payment Links.
  - It **doesn't support invoice items on the customer, one-off invoices, or subscriptions created outside Checkout**. That rules out Option B in section 5.
  - Customers see "Sold through Link".
  - **Unconfirmed:** the fee. The docs pages we read don't state it.
  - Sources: <https://docs.stripe.com/payments/managed-payments>, <https://docs.stripe.com/payments/managed-payments/how-it-works>.

## 8. Testing

- **Sandboxes** are isolated environments with their own keys. Stripe recommends general sandboxes over the legacy test-mode sandbox. Use separate sandboxes for local development and CI. Source: <https://docs.stripe.com/sandboxes>.
- **Test clocks** (Dashboard "simulations" or API):
  - Freeze and advance time. One step can move up to two subscription intervals.
  - Finishing a simulation deletes its customers and subscriptions.
  - Test renewal failures with card `4000000000000341` after a short trial. Test 3DS with `4000002760003184`.
  - Source: <https://docs.stripe.com/billing/testing>.
- **Stripe CLI.** Apache-2.0, v1.56.4 released 2026-12-14. `stripe listen --forward-to localhost:PORT/path` forwards events and prints a local signing secret. `--forward-thin-to` handles thin events. `stripe trigger <event>` fires fixtures. It needs a login and network access. Sources: <https://github.com/stripe/stripe-cli>, <https://docs.stripe.com/webhooks#test-locally>.
- **stripe-mock.** MIT, v0.207.0. It is a stateless mock built from the OpenAPI spec. It validates requests and returns **hardcoded** responses. It supports only the latest API version and doesn't simulate card errors. Run it with Docker `stripe/stripe-mock` on port 12111. Source: <https://github.com/stripe/stripe-mock>.
- **Practical CI with no network:**
  - Unit-test our webhook handlers with payloads signed by `generateTestHeaderString` and a fake secret.
  - Put the Stripe client behind a small interface and use an in-memory fake for state transitions.
  - Use stripe-mock only to check request shapes.
  - Test-clock scenarios need a sandbox and network. Run them as an opt-in job or a manual pre-release check.
  - All of these tools are permissive (MIT or Apache-2.0) and need no license exception.

## 9. Failed payments

- **Smart Retries** are on by default for new accounts: up to 8 retries within 2 weeks. You can set 1 week to 2 months, or define up to 3 custom retries.
- No retry happens without a payment method or on hard declines such as `stolen_card` or `authentication_required`.
- After the last retry, the subscription moves to `canceled`, `unpaid`, `past_due` (stays) or `paused`, depending on Dashboard settings.
- Source: <https://docs.stripe.com/billing/revenue-recovery/smart-retries>.
- **Dunning emails.** Optional Stripe emails cover failed payments, 3DS confirmation, trial-ending reminders (7 days before), renewal reminders and expiring cards (1 month before). They link to a Stripe-hosted page or the portal, where the customer can update the card. Source: <https://docs.stripe.com/billing/revenue-recovery/customer-emails>.
- **Statuses and what to do** (<https://docs.stripe.com/billing/subscriptions/webhooks#state-changes>):
  - `incomplete`: the first payment hasn't succeeded. The customer has 23 hours. Don't provision paid features.
  - `incomplete_expired`: the first payment never succeeded. Treat it as never subscribed.
  - `trialing`: provision.
  - `active`: provision.
  - `past_due`: a renewal failed. Notify, link to the portal, keep access during retries (our choice).
  - `unpaid`: retries are exhausted. Stripe says revoke access.
  - `canceled`: terminal. Revoke access and fall back to Free.
  - `paused`: no invoices. Restrict to Free until resumed.
- For us, "revoke" should mean dropping to Free plan limits, not deleting data.

## 10. Idempotency, mapping, local state

- **Idempotency keys.** All v1 POSTs accept an `Idempotency-Key`. Keys are up to 255 characters and kept at least 24 hours. Use V4 UUIDs or similar, never personal data. A reused key with different parameters errors. Retries return the saved first response, even a 500. Source: <https://docs.stripe.com/api/idempotent_requests>.
- For our invoice items, derive the key from workspace ID + period, so a replayed webhook can't double-bill.
- **Mapping.**
  - Store `stripe_customer_id` and `stripe_subscription_id` per workspace, as Stripe advises.
  - Put our workspace ID in `metadata` on the Customer and on `subscription_data.metadata` in Checkout. Also set `client_reference_id` on the Checkout Session. Invoices copy subscription metadata into `subscription_details.metadata`.
  - Keep metadata to opaque IDs. No names or emails.
  - Sources: <https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=checkout&ui=stripe-hosted>, <https://docs.stripe.com/billing/invoices/subscription#subscription-metadata>.
  - **Unconfirmed:** whether `client_reference_id` limits apply in this API version. It is a standard Checkout field.
- **Local copy.** Stripe's own pattern is to store status and access expiry locally and check them on each request, which avoids rate limits. Update the copy from webhooks by re-fetching the subscription, so out-of-order events converge on Stripe's current state. A periodic reconcile job that lists subscriptions covers missed events. Sources: <https://docs.stripe.com/billing/subscriptions/webhooks#active-subscriptions>, <https://docs.stripe.com/webhooks#event-ordering>.
- Billing rows belong in Postgres per our rules, not in Yjs.

## 11. Security

- **Restricted keys** (`rk_`) carry None, Read or Write per resource. Write includes Read. Stripe advises one key per service, least privilege, testing permissions in a sandbox, then trimming them using the key's request logs. Source: <https://docs.stripe.com/keys>.
- **Likely minimal set** for this integration:
  - Write: Checkout Sessions, Customers, Subscriptions, Customer portal sessions, Invoice items (Option B) or Meter events (Option A).
  - Read: Products, Prices, Invoices, Events, Promotion codes.
  - None for everything else, especially money movement, Connect and API key management.
  - **Unconfirmed:** exact permission names. Check each call against <https://docs.stripe.com/keys/permissions-reference> and the sandbox request logs.
- **Access policies** restrict a key to IPs or CIDRs. They replace the old IP allowlist. Our single VM has a fixed IP, so use them. Source: <https://docs.stripe.com/keys#access-policies>.
- **Key rotation.** The Dashboard can rotate a key with the old one still valid for up to 7 days. Keep keys in env vars or a vault, never in the repo. Scan for leaked keys. Source: <https://docs.stripe.com/keys#rotate-an-api-key>, <https://docs.stripe.com/keys-best-practices>.
- **Webhook secrets** (`whsec_`) are separate from API keys and unique per endpoint and mode. Roll them with up to 7 days of overlap. During the overlap Stripe signs with each active secret. Source: <https://docs.stripe.com/webhooks#roll-endpoint-secrets>.
- Webhook signature verification needs only the signing secret, not an API key. Re-fetching objects needs Read on those resources.

## Implications for us

1. Use stripe-node 23.x (MIT, zero runtime dependencies). Pin the exact version and its API version (`2026-11-18.endive`) in a decision record. The license audit has nothing new to clear.
2. Use hosted Checkout (redirect) in `subscription` mode with `billing_mode=flexible`, plus the Stripe-hosted customer portal. No card fields touch our pages, which keeps us in SAQ A. Payment pages need almost no CSP change.
3. Model one product and one monthly price per paid plan (Starter, Team, Business). Free has no Stripe subscription. Member limits stay in our server. Stripe never sees seat counts.
4. Bill AI usage with invoice items on the `draft` renewal invoice (Option B). Compute it from our Postgres micro-dollar ledger with an idempotency key per workspace and period. This keeps portal plan switching working, since usage items block portal updates. Revisit meters or Metronome only if usage visibility inside Stripe becomes necessary. Option B conflicts with Managed Payments.
5. Webhook route: raw-body parser scoped to one Fastify route. Verify with `constructEvent` at the default 300-second tolerance. Store event IDs for dedup. Enqueue and return 2xx fast. Always re-fetch the subscription before writing local state. Add a nightly reconcile job. Decide thin vs snapshot destinations in the plan. Thin is Stripe's new default.
6. Access rules: `active`/`trialing` gets paid features. `past_due` keeps them with a banner and portal link. `unpaid`/`canceled`/`paused`/`incomplete_expired` drop to Free limits without deleting data.
7. Beta partners get a 100% `repeating` coupon (`duration_in_months` as agreed) restricted to the plan product, so AI usage is still billed.
8. Taxes: turn on Stripe threshold monitoring now. Leave `automatic_tax` off until an accountant confirms home-state SaaS rules. Collect billing addresses from day one, so turning tax on later doesn't break invoice finalization.
9. CI stays offline: signed fixtures plus an in-memory Stripe fake, and optionally stripe-mock (MIT). Test-clock renewal and failure runs are a manual or opt-in sandbox job.
10. Use one restricted live key with an IP access policy for the VM, and a separate webhook secret per environment. Document a rotation runbook using the 7-day overlap.
