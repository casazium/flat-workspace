# M7 plan: beta, billing and hardening

Status: **approved 2026-12-15 with the recommended answers** (questions at the end). PR 1 merged as #109 ([decision 0088](../decisions/0088-plans-and-limits.md)); PR 2, Stripe, merged as #111 ([decision 0089](../decisions/0089-stripe.md)); PR 3, managed AI on the invoice, in [decision 0090](../decisions/0090-ai-on-the-invoice.md); PR 4, deleting a workspace and an account, in [decision 0092](../decisions/0092-deleting-workspaces-and-accounts.md); PR 5, backups, in [decision 0093](../decisions/0093-backups.md); PR 6, the security review, in [security-review.md](../security-review.md) and [decision 0094](../decisions/0094-security-scans.md). Reviewed independently on 2026-12-15 and changed for it; what changed is under "The review". Milestone M7 of [the week-2 re-plan](replan-week-2.md): "Stripe flat plans; the backup and restore drill; fixes from the security review; the iOS install test." The proposal's row adds "20 partners moved over". Research behind it, with sources: [Stripe](../research/m7/stripe.md) and [backups and the security review](../research/m7/backups-and-review.md), both 2026-12-15.

## Goal

A partner team can run on the product with nothing more than a card, or with nothing at all while we comp them, and lose nothing if the server dies. Before anyone pays, we know what an attacker would try and have closed what we found.

**Acceptance (from the proposal and the re-plan):**

- Flat plans in Stripe at the proposed prices, with the limits each plan promises enforced on the server.
- Managed AI billed at provider cost plus 10%, on the same monthly invoice.
- Backups off the server, and one restore drill to a new server, with the time it took and how much was lost written down.
- A security review with its findings fixed or recorded.
- The iOS install test, by hand.
- What moving 20 partners over needs from the product. Recruiting them is not code, and it is not in this plan.

Partners already use staging, so also: nothing that works today gets worse.

## What already exists

- **Plans exist only in the pricing calculator.** `apps/web/src/pricing/plans.ts` has Free, Starter ($39, 10 members), Team ($99, fair use to 100) and Business ($249), as of 2026-11-22. The server has no plan, tier or subscription anywhere, and caps no members.
- **One storage quota for every workspace:** `WORKSPACE_STORAGE_GB`, 2 GB by default, handed to the app once at start. Attachments and imports both count against it (`app.workspace_attachment_bytes()`, migration 0018). A file is at most 25 MB.
- **Members join only by invite link.** Invite links aren't addressed to anyone and may have a use limit. Taking one up takes the workspace's lock (`accounts.ts:88`). Roles change through the upload queue (`memberChange`, `upload/changes.ts:200`), under the same lock, and guests can be made members there.
- **History is kept 30 days for everyone.** The page service stamps each version with its expiry when it saves it (`expires_at`, from `HISTORY_DAYS`; `apps/sync/src/history.ts:34`). The API server deletes expired versions nightly (`pruneHistory`, `apps/server/src/bin.ts:115`). Nothing is per workspace.
- **AI is metered, capped and priced in our own Postgres** (migration 0030, [decision 0079](../decisions/0079-ai-settings-metering-endpoints.md)):
  - `app.ai_usage` charges managed AI at provider price plus 10%, in micro-dollars per workspace per month, and keeps 13 months.
  - Admins set a workspace cap and a per-person cap. The server adds its own: `AI_WORKSPACE_MONTHLY_CAP` ($10 by default), plus a server-wide budget.
  - Nothing is billed.
- **Workspaces are made only by the operator** (`admin invite … --role owner`). Sign-up is invite-only by every route.
- **Several things don't exist yet:**
  - deleting a workspace (`deleteWorkspace` is a capability owners have, but nothing uses it)
  - deleting an account
  - exporting a whole workspace (`packages/export` writes only one page, for the agent tools)
- **Roles:** owners add `manageOwners` and `deleteWorkspace` to what admins can do. There is no audit log. The closest things are `app.agent_action` and the token activity list.
- **No inbound webhooks.** Slack is OAuth only. Routes already add their own body parsers in a scope: unsubscribe takes any body as a buffer (`unsubscribe.ts:61`), OAuth reads forms, uploads and imports read streams. The webhook route follows them. The global body limit is 64 KB, and the `text/plain` parser is removed against cross-site forms.
- **Headers and the CSP** are set in staging's Caddyfile, in `index.html`'s `<meta>` and in `apps/web/src/check/csp.ts`. Coolify's compose has no Caddy: its own proxy sits in front.
- **Deploy:** one VM, Docker Compose or Coolify, Caddy in front ([decision 0015](../decisions/0015-staging-host.md)).
  - Services: Postgres 17.6 (`wal_level=logical`), the page service, the API, and PowerSync with its own storage database on the same Postgres, compacted nightly.
  - Attachments are files on a disk volume, named by SHA-256 under a folder per workspace ([decision 0060](../decisions/0060-attachments.md)). A daily sweep deletes files no row uses, if the file was written more than 24 hours ago: it goes by when the file was written, not by how long it has been unused.
- **Backups: none.** The READMEs say to back the attachments volume up with the database. [M4's plan](m4-import.md) left an S3-compatible store "for M7's backup drill".
- **Security already in place:** a page in [security.md](../security.md) covers who sees what, uploads, AI, tokens, OAuth and what removing access can and can't do. The API checks origins for auth and consent, and rate-limits sign-in codes, links, search, tokens and AI. `tools/advisories` checks Better Auth's advisories weekly. There's no general dependency, secret or image scan.
- **Stand-ins to copy for tests:** the AI stand-in (`AI_STANDIN`, refused in production), the Slack stand-in HTTP server on :4324 that e2e points `SLACK_URL` at, mail to a file in e2e and to memory in unit tests, and per-test databases (`testDatabase()`).
- **The latest migration is 0034 and the latest decision 0087.** #106 and #107 are still open.

## Scope

**In M7:**
- plans and their limits on the server
- Stripe Checkout, the customer portal, webhooks and a nightly check
- managed AI on the invoice
- comped plans for partners
- deleting a workspace and an account
- backups and the restore drill
- the security self-review, the scanning tools in CI and the fixes they lead to
- the iOS install test
- an onboarding guide for partners

**Not in M7:**
- self-serve sign-up (question 7)
- the whole-workspace export (question 8)
- the audit log and Business's admin controls (question 1)
- SSO
- invoices paid by bank transfer, and contracts
- Stripe Tax switched on (question 9)
- an outside penetration test (question 12)
- a status page and alerting beyond a backup that didn't run

## Design

### Plans and their limits

A plan is a row per workspace, `app.workspace_plan`: the plan, where it came from (`free`, `stripe` or `comped`), its Stripe status, and the period end. A missing row is Free. The plans and what each allows live in one module, read by the API, the page service and the web app:

| | Free | Starter | Team | Business |
| --- | --- | --- | --- | --- |
| Price a month | $0 | $39 | $99 | $249 |
| Members (guests don't count) | 3 | 10 | 100 (fair use) | no cap |
| Storage | 2 GB | 50 GB | 250 GB | 1 TB |
| Page history | 7 days (q. 5) | 30 days | 1 year | 1 year |
| Managed AI | no: own key or endpoint (q. 3) | yes, at cost + 10% | yes | yes |
| How it's bought | nothing to buy | Checkout | Checkout | a Checkout link we send (q. 1) |
| API tokens and MCP | yes (q. 4) | yes | yes | yes |

- **Members:** the cap is checked wherever someone becomes a member, under the workspace lock both paths already take:
  - taking up an invite link: refused when the workspace is full, with a message naming the plan and its cap
  - making a guest a member, or bringing a removed member back, through the upload queue: refused like any other refused change. A device that queued it offline shows it under "Couldn't save" with the reason. `packages/access` doesn't know plans, so the device can't tell before it's sent.

  Making an invite link isn't refused, since a link names nobody; the invite screen shows the seats left. Members count once however many devices they use.
- **Storage:** `WORKSPACE_STORAGE_GB` becomes the Free plan's number. Each plan's quota replaces it in the existing check, in attachments and imports alike.
- **History:** the expiry moves from save time to prune time. The nightly prune deletes a workspace's versions older than the **longest history it has had on any day in the last 90 days**, read from the log of plan changes. So:
  - an upgrade lengthens history at once, versions already saved included
  - after a downgrade, a lapsed payment or an ended comp, nothing goes for 90 days. Owners get a notice and an email 14 days before older versions go.
  - a webhook mistake, which the nightly check corrects within a day, deletes nothing.

  The page service stops stamping `expires_at`; it no longer needs to know plans.
- **Over a limit, nothing is deleted** (question 6), except history after 90 days, as above. This happens after a downgrade, a lapsed payment or an ended comp. What changes:
  - New members aren't let in above the cap, and nobody already in is removed.
  - Uploads and imports are refused above the quota.
  - Managed AI stops until a key, an endpoint or a paid plan is set.
  - A notice tells owners and admins what's over and how to fix it.
- **Fair use:** "over 100 members moves to Business" is a notice, not a block, and concurrent connections are measured, not capped, during the beta.
- **Every plan change is logged** in `app.workspace_plan_change`, from whatever source: Stripe, a comp, its end or the operator. History reads it.
- **The operator sets plans by hand** with `admin plan <workspace> <plan> [--comped-until <date>]`, for comps, and makes a Business Checkout link with `admin checkout <workspace> business` (question 1).

### Paying: Stripe Checkout and the customer portal

- **Hosted Checkout, by redirect, in subscription mode, for buying** (Stripe's recommendation; card fields never touch our pages, which keeps us in PCI's SAQ A). **The Stripe-hosted customer portal for changing plan, cancelling, cards and invoices.**
  - One product with one monthly price per paid plan. Free has no Stripe subscription.
  - Stripe never sees member counts: the plan is the price.
  - Annual prices are not in the beta.
- **Who:** owners only buy, change and cancel. Admins see the plan and usage, and members see nothing about billing.
  - **A workspace has one Stripe customer, made by our server** before its first Checkout, under the workspace lock, with its id stored and the workspace id in its metadata. An abandoned Checkout leaves no stray customer.
  - **One open Checkout at a time:** a new one expires the workspace's previous open session first. A workspace that already has a subscription gets the portal instead.
  - If a second subscription appears anyway, the webhook keeps the newest, cancels the other with a refund, and emails the operator.
  - Sessions use `billing_mode=flexible`, as the research recommends.
- **The plan screen** at `/plan`, for owners and admins:
  - the plan, its limits and what's used (members, storage, managed AI this month)
  - for owners, the Upgrade button, which goes to Checkout, and Manage billing, which goes to the portal
  - the status when it isn't active (past due, cancelling at period end, comped until a date)

  Prices on the screen come from the plans module, which also feeds the pricing calculator.
- **Webhooks** at `/api/stripe/webhook`, on their own route:
  - It has its own raw-body parser and a larger body limit, verified with `constructEvent` and the endpoint secret at the default 300 s tolerance. It answers 2xx fast and works afterwards.
  - **The work is done before the answer:** fetching the subscription and writing our row takes well under a second, so the route answers 2xx only once it's done, and an error makes Stripe try again. An event is marked done after it succeeds, so a repeat of a done event does nothing and a failed one runs again.
  - The route is left out of the per-address rate limits. Its signature is checked first, before any work.
  - **Payloads are never trusted for state:** for each subscription event the server fetches the subscription from Stripe, maps it to the workspace through our stored ids (never through metadata alone), and writes our row. Events arriving out of order can't move a plan backwards.
  - Events handled:
    - `checkout.session.completed`
    - `customer.subscription.created`, `customer.subscription.updated` and `customer.subscription.deleted`
    - `invoice.created` (for AI, below)
    - `invoice.paid`
    - `invoice.payment_failed`
  - Classic snapshot events, re-fetched, unless PR 2 finds the SDK's thin events cover these subscription events as simply. PR 2 decides, in its decision record.
- **A nightly check** compares every workspace on a Stripe plan with Stripe's subscription, fixes our row to match, and logs any difference. A webhook lost for three days can't leave a workspace on the wrong plan.
- **What each status means:**
  - `active` and `trialing`: the plan.
  - `past_due`: the plan, with a notice to owners and a link to the portal, while Stripe's Smart Retries run (up to 8 tries in 2 weeks by default).
  - `unpaid`, `canceled`, `paused` and `incomplete_expired`: Free's limits, with nothing deleted, and buying again restores the plan.
  - `incomplete`: Free until it's paid.
- **The portal's settings,** made by a script with the products: switching between Starter and Team; upgrades at once with the difference charged then; downgrades at the period end; cancelling at the period end; no pausing.
- **Stripe sends receipts, failed-payment emails and its own reminders** (set in its dashboard), so we write none.
- **Keys:** one restricted live key with an IP access policy for the server, a webhook secret per environment, and both in env. A rotation runbook uses Stripe's 7-day overlap. Test mode keys on staging.
- **Dependency:** `stripe` 23.3.0 (MIT, no runtime dependencies), pinned with its API version `2026-11-18.endive` in a decision record.

### Managed AI on the invoice

- **Billed by whole calendar months, as the meter counts them.** `app.ai_usage` keeps UTC calendar months, and Stripe renews on the day the subscription began. So a renewal invoice gets one line per calendar month that has ended and isn't billed yet: "Managed AI, December 2026: $4.12 (provider cost $3.75 + 10%)". The month in progress waits for the next invoice.
  - A month is billed only once it ended more than a day ago, so its last reservations have settled (they settle within 10 minutes).
  - Only renewal invoices get lines (`billing_reason` `subscription_cycle`), not the invoices an upgrade's proration makes.
  - Lines are added at `invoice.created`, while the invoice is a draft, about an hour before Stripe finalizes it.
  - Not Stripe's metered prices: Stripe's own docs say the portal can't change a subscription with a usage-based price, only cancel it.
- **Our own ledger says what's billed:** `app.ai_billed` has one row per workspace and month, unique, written before the line is added and marked with the line's id after. Stripe's idempotency keys last about a day, so they guard a retry, not a month billed twice. The nightly check finishes any row left half-done, looking the line up in Stripe by its metadata before adding it again.
- **When a subscription ends,** by cancelling at the period end, by deletion or by a lapsed payment, everything not yet billed (the month in progress included) goes on a final invoice, made and charged at once. If Stripe can't charge it, that invoice follows Stripe's usual reminders.
- **What a workspace has spent is ours, as it is now:** the plan screen shows it, the caps admins set still stop it, and the invoice item says "Managed AI, December 2026: $4.12 (provider cost $3.75 + 10%)".
  - If `invoice.created` is missed, the month stays unbilled in our ledger and goes on the next renewal or final invoice.
- **Caps:**
  - Comped workspaces: the server's cap, `AI_WORKSPACE_MONTHLY_CAP` ($10 by default), as now.
  - Paid workspaces: the cap their admins set. If they haven't set one, `AI_PAID_DEFAULT_CAP` ($50); the most an admin can set is `AI_PAID_MAX_CAP` ($500), against a stolen card running up a bill (question 13).
  - Comped usage counts against its own server-wide budget, `AI_COMP_MONTHLY_BUDGET`, so partners we pay for can't use up what paying workspaces need.
  - Free: no managed AI, read from the plan, so no migration changes the setting.
- **Comped partners get managed AI free up to the server's cap during the beta** (question 3). It is metered as usual, and their months are marked in the ledger as not billed.

### Comped plans for partners

A partner's workspace gets Team, free for 12 months from the day it starts, as the proposal promises signed partners (question 2). The operator sets it; there's no card and no Stripe customer. The plan screen shows "Team, free until 3 February 2028", and the owner can buy any time.

Two weeks before a comp ends, owners get an email and a notice. On the day, the workspace moves to Free's limits, with nothing deleted. Workspaces on staging today become comped Team when the migration runs.

### Deleting a workspace and an account

- **An owner deletes a workspace** after typing its name.
  - **At once:** every membership is marked removed, with the reason "workspace deleted", so the purge path members already have takes every device's copy, and sync, the page service, tokens, OAuth grants, Slack and email all stop, since each checks membership. Memberships already removed keep their own reason.
  - **The Stripe subscription is cancelled at once,** with unbilled AI on a final invoice and no refund in the beta.
  - **After 30 days:** pages, rows, bodies, history, attachments, tokens, AI usage and every other row of the workspace are purged.
  - **The operator can undo it** within the 30 days: memberships removed for the deletion come back, others don't. The subscription doesn't come back; the owner buys again.
- **A person deletes their account** from their settings after a sign-in code.
  - If they are a workspace's only owner and others are in it, they must make someone else owner first. If they are its only member, the workspace is deleted with it. A workspace from M1 with no owner at all is left to the operator.
  - Their read-only links pass to an owner first, as when a member leaves: today `page_link.created_by` would delete them with the account (`ON DELETE CASCADE`, migration 0006). Other cascades are checked the same way; a property conflict's author becomes null rather than deleting the conflict.
  - What they wrote stays, credited to "a deleted account". The AI screen and the activity list already say that; history authors and comments are made to say it too.
- **Backups keep deleted data until they expire:** 35 days at most (below). The privacy page says so.

### Backups and the restore drill

- **The bucket:** S3-compatible, off the server, with versioning and S3 Object Lock in governance mode for 35 days (question 10). The backup tools expire and prune their own old files, which needs delete; with versioning and the lock, a delete only hides a file, and nothing locked can really go before 35 days, even with the server's key. PR 5 checks that pgBackRest and restic both behave with such a bucket before settling it.
- **Postgres: pgBackRest** (MIT), run inside the Postgres container, which is our own image (below), by a schedule in that container:
  - a full backup each week and differentials each day
  - the write-ahead log archived continuously (`archive_timeout` 60 s)
  - encrypted, in the bucket
  - restorable to any moment in the last 14 days
- **A nightly `pg_dump`** of the application database to the same bucket, kept 35 days, as a second, simpler way back.
  - Coolify's own database backups are dumps only, with no point-in-time recovery, and do nothing on plain Compose, so our job runs on both.
- **Attachments: restic** (BSD-2-Clause) to the same bucket under another prefix, every 15 minutes, kept 35 days, with a weekly check that reads a part of the data back.
- **Postgres and files agree on restore:**
  - By default the database is restored to the time of the last attachments snapshot, not to the newest moment. Files uploaded after it would otherwise be missing; the runbook says how to choose the newest moment instead and what that costs.
  - Files are never overwritten (they're named by content).
  - **The sweep records when a file was first found unused** (`app.attachment_unused`), and deletes it only after 7 days unused; it's cleared if a row uses the file again. Today's sweep goes by when the file was written, so this is new code, not a number.
  - A check after restore lists rows whose file is missing and files no row uses.
- **PowerSync is not backed up.** After a restore, its storage database is emptied and its replication slot dropped and made again, and it replicates from the restored database. Every device then downloads its data again. `pg_replslot` is left out of backups, as the Postgres docs advise.
- **Devices that were offline across a restore** may send back changes made after the restore point: queued row writes, and page text in their local copy. They go through the same checks as any write and are kept (question 11): it's work someone did, not a leak. The runbook says what it looks like.
- **The image:** pgBackRest needs Postgres's data directory and runs from `archive_command`, so Postgres runs from our own image (the official one plus pgBackRest and a scheduler), built in CI. restic runs in a small service that mounts the attachments volume. The same in Compose and Coolify.
- **Alerts by email to the operator:**
  - archiving failing (`pg_stat_archiver`) or the write-ahead log growing past a size, within 15 minutes: if the bucket is down, the log piles up until Postgres stops on a full disk
  - no successful backup of either kind for 26 hours
- **The drill** follows a written runbook (`deploy/restore.md`):
  1. Restore to a new VM from the bucket alone, to a moment we choose.
  2. Bring up PowerSync from empty, and check pages, rows, history, attachments and sign-in against counts taken before.
  3. Write down how long it took and how much was lost.

  Targets: under 2 hours to get back; under 15 minutes of writes and files lost. Done once before the beta, then every three months.
- **Revocations in the lost window** (members removed, tokens revoked, links switched off) are lost with it. After a restore, owners get an email asking them to check their members and tokens, and the runbook lists what to check.

### The security review

- **A self-review against OWASP ASVS 5.0:**
  - Level 1 throughout
  - Level 2 for sessions, authorization, files and OAuth, the parts where a mistake leaks a workspace
  - cross-checked with the OWASP Top 10:2025 and the API Security Top 10 2023

  The result is `docs/security-review.md`: each requirement by its ID (ASVS's text is CC BY-SA, so we cite rather than copy), our answer, and the evidence (a test or a file). Findings are fixed in their own PRs or recorded with a reason.
- **A threat model:**
  - who might attack: a member reaching another workspace, a guest reaching past their pages, a stolen token, a hostile page an agent reads, a forged webhook, and someone with the server's disk or a backup
  - what each would try, and what stops it
- **Scans in CI**, run there and not shipped, all MIT or Apache-2.0:
  - gitleaks on every push
  - OSV-Scanner on the lockfile on every push and weekly
  - Trivy on our images
  - a ZAP baseline scan against the e2e stack, weekly

  Each fails CI on a finding not listed in its allowlist with a reason. TruffleHog (AGPL-3.0) and Barman (GPL-3.0) are not used.
- **Things the review must look at, which we know about now:**
  - The new webhook route: signature, replay, body limit.
  - Checkout redirects: that the return address is ours only.
  - Billing actions: owners only, checked on the server.
  - Deletion and purge.
  - Backups: encrypted, and locked so the server's key can't really delete them.
  - The CSP after adding Stripe's redirect, in all three places it's set.
  - Rate limits on the new routes, the webhook's exception included.
  - The 64 KB body limit and the parsers.
  - Cookies: `Secure`, `HttpOnly`, `SameSite`.
- **For partners:** a short security overview drawn from `security.md` and the review, and answers to a standard questionnaire (the Cloud Security Alliance's CAIQ), ready before the beta.

### The iOS install test

The open task, by hand on a real iPhone:
- the Home Screen install
- `persist()` granted
- the local copy surviving 8 days without use

Results go in the acceptance list. It needs the user's iPhone.

### Moving partners over

The product side of moving 20 partners:
- an onboarding guide (`docs/partners/onboarding.md`): making the workspace and inviting the team, importing their export, rebuilding databases, connecting Slack and AI, what's comped and until when
- `admin plan` for comps
- the checks we already have: the import check and the import screen

Recruiting, interviews and contracts are outside this plan.

## Pull requests

Each leaves the repo buildable and tested, with its decision record. Migrations from 0035, decisions from 0088.

1. **Plans and their limits:**
   - `app.workspace_plan` (0035)
   - the plans module, shared with the pricing calculator
   - member caps on both paths, storage quota by plan (passed per workspace, not once at start)
   - history pruned at prune time from the plan log, with the 90-day hold and its notice, and `app.workspace_plan_change` (0035)
   - managed AI off on Free
   - the over-limit notices
   - `admin plan`
   - the plan screen without buying
   - staging's workspaces become comped Team, for 12 months from the migration
2. **Stripe:**
   - the customer made first, one open Checkout at a time, the portal and its settings, `admin checkout`
   - the webhook route with its own raw-body parser
   - events marked done after they succeed, re-fetching, status mapping, the second-subscription rule
   - the nightly check
   - comp-ending emails
   - the Stripe stand-in for e2e
   - the decision record for `stripe` 23.3.0 and the license audit
3. **Managed AI on the invoice:** `app.ai_billed`, one line per ended calendar month at `invoice.created` on renewals, the final invoice when a subscription ends, the nightly catch-up, the paid caps and the comp budget.
4. **Deleting a workspace and an account:** memberships removed with their reason, the 30-day hold and purge, Stripe cancellation with the final invoice, the last-owner rule, links passed on, the cascades checked, "a deleted account" in history and comments, the operator's undo, and the privacy text about backups.
5. **Backups:**
   - our Postgres image with pgBackRest
   - the backup services in Compose and Coolify
   - restic for attachments, and `app.attachment_unused` with the 7-day delay in the sweep
   - the archiving and missed-backup emails
   - `deploy/backup.md` and `deploy/restore.md`
6. **The security review:** the scans in CI with their allowlists, `docs/security-review.md`, the threat model, and fixes small enough to go with it. Larger fixes become their own PRs: 6b, 6c…
7. **Acceptance:**
   - the restore drill on a new VM, with its numbers
   - the iOS test results
   - the onboarding guide and the security overview for partners
   - the acceptance list
   - the demo script

Seven PRs, one over the re-plan's six. PR 6 may split once the review's findings are known.

## Testing

Every test file has positive, negative and edge-case suites, and coverage stays at or above each package's thresholds.

- **Plans:**
  - every limit at its edge: the 3rd and 4th member on Free, the 10th and 11th on Starter, two invites taken at once for the last seat, a guest made a member into a full workspace (and the same change queued offline), a quota exactly reached
  - history: a version on the day it expires and the day after; an upgrade lengthening versions already saved; a downgrade holding everything 90 days, the notice at day 76, deleting at day 91; a plan bounced by a webhook mistake deleting nothing
  - nothing deleted over a limit
  - guests never counted
- **Stripe, offline in CI:**
  - The server takes a Stripe client it's given.
  - Unit and server tests use an in-memory fake with the few calls we make.
  - Webhooks are tested with payloads signed by the SDK's `generateTestHeaderString`:
    - a bad signature, an old timestamp, a repeat
    - events out of order
    - an event for an unknown customer
    - a subscription that the re-fetch shows changed again
  - e2e uses a Stripe stand-in server, like Slack's, with the SDK pointed at its host: its "Checkout" page sends the signed events the real one would, and it answers the subscription and invoice reads the server makes after them.
  - Two owners starting Checkout at once; a second subscription arriving; an event failing halfway and running again.
  - A by-hand run in Stripe's test mode, with a test clock for a renewal and a failed payment, is in the acceptance list.
- **AI on the invoice:**
  - With a subscription that renews mid-month (the 17th), each line matches its calendar month in `app.ai_usage` to the micro-dollar, rounded once, to cents.
  - A month that ended less than a day ago waits; a repeated `invoice.created` adds nothing; a proration invoice gets nothing; a half-done ledger row is finished without a second line.
  - A missed month goes on the next invoice; a cancelled subscription's final invoice has everything unbilled, the month in progress included.
  - Comped months are never billed.
- **Deletion:** the test lists every table in the `app` and `page_bodies` schemas from the database. Each must be purged by `workspace_id`, purged through a parent named in the test's map (history through its page, for example), or be on a short list of account-level tables with a reason (Better Auth's). So a table added later without its purge fails the test. Devices get purge events through the membership change. The undo brings back only the deletion's memberships. The last-owner rule, links passed on and the cascades hold.
- **Backups:** the backup and restore scripts run in CI against a throwaway Postgres, with pgBackRest and restic writing to local folders (both support them), restoring and comparing counts. No S3 stand-in is added: MinIO and Garage are AGPL. The bucket itself is tested in the drill. The sweep's 7 days are tested with a clock.
- **Mutation checks** on the limits, the webhook's checks and the purge, as in earlier milestones.

## What's needed from you

These are accounts, keys and hands that the plan can't make:
- **Stripe:** a test-mode account for staging and later a live one, the products and prices made in it (a script makes them from the plans module), a restricted key and the webhook secret.
- **The backup bucket:** provider and account (question 10), with versioning and Object Lock on, and keys for the server and for the operator.
- **A second VM** for the drill, which can be thrown away after.
- **An accountant's word on sales tax** (question 9), and **counsel's terms, privacy policy and data-processing agreement** (the proposal's week-14 item). Checkout links to the terms.
- **An iPhone** for the install test.

## Risks

- **A webhook bug moves a paying team to Free.** Re-fetching, the nightly check, and Free's limits never deleting anything keep the damage to a notice. The operator can set a plan by hand.
- **Billing AI at cost leaves no margin for mistakes.** The invoice line is computed from the same rows the meter already shows. A test holds them equal.
- **pgBackRest in our own Postgres image** is one more image to keep current. CI rebuilds it weekly on the official image's updates, and Trivy scans it.
- **The restore drill finds that restoring takes longer than 2 hours.** Then we say so and fix the slow step before the beta. That is what the drill is for.
- **The review finds more than fits.** PR 6 splits, and what can wait past the private beta is recorded with a reason.

## Questions

Each has a recommended answer.

1. **Which plans can be bought in the beta, and how?**
   - *Recommended:* Starter and Team through Checkout and the portal.
   - Business has a Stripe price but isn't offered on the screen or in the portal, since its audit log and admin controls aren't built. A team that needs it (over 100 members, say) pays by card through a Checkout link we make with `admin checkout`. Building its extras is a plan after the beta.
2. **How are partners comped, and for how long?**
   - *Recommended:* Team for 12 months from the day each starts, as the proposal promises signed partners ("free Team plan for 12 months"), kept in our own database with no Stripe customer. They can buy any time.
   - The other way is a 100% coupon in Stripe. Checkout can skip the card when nothing is due (`payment_method_collection=if_required`), so it needs no card either; it puts partners in Stripe from the start, at the cost of a Stripe customer per partner and coupons to manage.
   - A shorter comp, to the go/no-go (11 April 2027), would contradict what partners were told.
3. **Managed AI by plan?** The proposal says two things: Free's row lists "own-key AI", and the Managed AI row says "Any plan".
   - *Recommended:* Free has its own key or endpoint only, since billing managed AI needs a card and Free has no Stripe customer.
   - Comped partners get managed AI free up to the server's cap during the beta.
   - Paid plans pay at cost plus 10% on the invoice, within the cap their admins set.
4. **MCP on every plan, or from Team up?** The proposal says both: "MCP server with scoped tokens on every plan" in the MVP table, and "API and MCP" in Team's row.
   - *Recommended:* every plan, as M6's acceptance said.
5. **History by plan?**
   - *Recommended:* Free 7 days, Starter 30, Team and Business a year.
   - After any drop, older versions are kept 90 days, with a notice 14 days before they go.
6. **Over a limit after a downgrade, a lapsed payment or an ended comp?**
   - *Recommended:* nothing is deleted, except page history older than the new plan allows, after 90 days and a notice.
   - No new members above the cap, no uploads above the quota, and managed AI stops.
   - Owners and admins get a notice.
   - The other way for history is to keep it, hidden, until the workspace pays again, which keeps every version of every Free workspace forever.
7. **Self-serve sign-up?**
   - *Recommended:* off for the private beta. Workspaces are still made by us.
   - Turning it on is a short PR when wanted, since Checkout already works.
8. **The whole-workspace export** (the MVP's "Markdown plus YAML export that round-trips") isn't built and isn't in any milestone.
   - *Recommended:* its own plan, right after M7 and before the beta, since "open formats in and out" is the pitch and partners will ask how they'd leave.
   - The other way is to add it to M7 as about three more PRs.
9. **Sales tax?**
   - *Recommended:* Stripe Tax stays off, addresses are collected at Checkout from the start, and Stripe's threshold monitoring is on, until an accountant says what our state requires.
   - Turning it on later is a setting, and costs 0.5% a transaction.
10. **Where do backups go?**
    - *Recommended:* Backblaze B2, which offers S3 Object Lock.
    - Cloudflare R2, already the account that forwards support mail, has "bucket locks", which aren't S3 Object Lock. It works only if PR 5 finds they give the same protection.
    - Either way: versioning and the lock on, separate from anything staging serves. Your account, your choice.
11. **Changes from devices that were offline across a restore?**
    - *Recommended:* kept, through the same checks as any write.
    - The other way is to refuse writes from before the restore, which loses that work.
12. **An outside penetration test?**
    - *Recommended:* not before the private beta (10–20 teams), whose answer is the self-review, the scans and the questionnaire.
    - Budget one before general availability.
13. **Managed AI caps for paying workspaces?**
    - *Recommended:* $50 a month if their admins set nothing, and at most $500 however they set it, both server settings.
    - A team that needs more asks us.

## The review

An independent review on 2026-12-15 checked the draft against the code and the research. What changed for it:

- **History:** the draft said nothing is deleted over a limit while history dropped after 30 days, which would delete partners' year of history a month after a comp ended. It also misread how history expires: the page service stamps each version when it saves it, and the API server prunes. Now expiry is worked out at prune time from the plan log, held 90 days after any drop, with a notice.
- **AI billing:** the draft billed "the month" on renewal invoices, but the meter counts calendar months and Stripe renews on its own day; it relied on Stripe's idempotency keys, which last a day; and it lost the last period's AI when a subscription ended. Now lines are per ended calendar month, with our own ledger, and a final invoice when a subscription ends.
- **Member caps:** a guest made a member through the upload queue would have got past a cap checked only on invites. Both paths are checked now; making an invite link isn't, since a link names nobody.
- **Backups:** delete-less keys would have broken pgBackRest's and restic's own expiry; now the bucket's versioning and Object Lock give the protection. A database restored to any minute could name files backed up only hourly; now files go every 15 minutes and the database is restored to the last file snapshot by default. Archiving that fails now alerts, before the disk fills. Where pgBackRest runs is said.
- **The sweep** goes by when a file was written, not how long it's been unused, so the 7-day delay needs its own record.
- **Deletion:** deleting an account would have deleted that person's read-only links (`ON DELETE CASCADE`); now they pass to an owner. "Hidden at once" is now memberships removed with a reason, so the undo knows which to bring back.
- **Stripe:** one customer made by the server first, one open Checkout at a time, events marked done only after they succeed, the portal's settings (no pausing; downgrades at the period end), `billing_mode=flexible`, and the webhook out of the rate limits.
- **Questions:** the comp follows the proposal's 12 months; question 2's claim that a coupon needs a card was wrong, since Checkout can skip the card when nothing is due; question 3 now names the proposal's two answers; Business's way of paying, the paid AI caps and history over a limit are settled or asked.
- **Smaller:** routes already add their own body parsers; the CSP is set in three places; Coolify has no Caddy; revocations made in the lost window are re-checked after a restore; CI tests backups against local folders, since the S3 stand-ins are AGPL.

