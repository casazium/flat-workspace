# M7 acceptance: which tests show each item

Each acceptance item from [the M7 plan](m7-beta.md), with the tests that show it, and the checks by hand with their results. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit at a desktop's size, and again at a phone's, against all four services and Postgres in CI. No real Stripe runs in CI: server tests use an in-memory fake and payloads signed by the SDK, and end-to-end tests a Stripe stand-in, like Slack's. The checks that need a bucket, a VM, an iPhone or Stripe's test keys are [PR 7b](m7-7-acceptance.md)'s, and their results are open until it merges. Line numbers are where each test starts, as of M7 PR 7a; `node tools/acceptance-refs/src/bin.ts` checks each one.

## Plans and their limits

- `apps/web/e2e/members.spec.ts:99` on Free, the third member joins, the fourth is told the plan is full, and the owner sees why on the plan screen.
- **The plans:** `packages/schema/src/plans.test.ts:9` the four plans, each with the limits the M7 plan set; `:21` owners, admins and members are counted, guests not. `apps/server/src/plans/plans.test.ts:116` a workspace with no plan is on Free.
- **Members at the edges:** `apps/server/src/plans/plans.test.ts:126` the third member into Free through an invite, the fourth refused, naming the plan and its cap; `:138` the tenth into Starter, the eleventh refused; `:537` of two invites taken at once, exactly one gets the last seat; `:155` a guest made a member into a full workspace through the upload queue is refused, and let in once a seat is free.
- That same change made offline is listed under "Couldn't save" with the plan's reason, not "The change is too large" (fixed in PR 7a): `apps/web/e2e/members.spec.ts:123`, and the words `apps/web/src/workspace/unsaved.test.ts:162`.
- **Guests not counted:** `apps/server/src/plans/plans.test.ts:146` guests join a full workspace and take no seat; `apps/web/src/workspace/Members.test.tsx:197` the seats left count members, not guests.
- **Storage quota:** `apps/server/src/plans/plans.test.ts:179` each plan's quota, Free's from the server's setting; `:594` exactly at the quota is within it, a byte over is over; `apps/server/src/attachments/attachments.test.ts:275` an upload past it is refused and nothing kept; `apps/server/src/imports/imports.test.ts:380` so is an import.
- **History by plan:** `apps/server/src/plans/plans.test.ts:199` an upgrade lengthens history at once, versions already saved included; `:571` a version is kept on its last day and deleted the day after; `:208` after a downgrade older versions are held 90 days, owners told on day 76, deleted on day 91; `:560` a plan bounced to Free and back within a day, as a webhook mistake would, deletes nothing.
- **Managed AI off on Free:** `apps/server/src/plans/plans.test.ts:188` managed AI is off on Free, and a workspace's own key still works there.
- **Nothing deleted over a limit:** `apps/server/src/plans/plans.test.ts:251` a workspace dropped to Free with five members has its owners and admins told once of each limit passed; `:410` a removed member brought back into a workspace filled meanwhile is refused; `apps/server/src/stripe/billing.test.ts:98` cancelling in the portal ends on Free with nothing deleted.
- **`admin plan`:** `apps/server/src/plans/plans.test.ts:321` sets and shows a plan, comps included, and tells of limits passed at once; `:374` the operator's mistakes get the usage and change nothing.
- **Comps and their end:** `apps/server/src/plans/plans.test.ts:303` owners and admins are told, and owners emailed, two weeks before a comp ends, once for each end; `:627` a comp ends exactly at its end, the move to Free recorded once; `:236` history is held from the moment it ended. `packages/db/src/plans.test.ts:202` staging's workspaces become comped Team for 12 months when the migration runs.
- **The plan screen:** `apps/web/src/workspace/PlanScreen.test.tsx:44` the plan, its comp's end, and what the workspace uses of each limit; `:58` what each limit passed means and how to fix it.

## Stripe

- `apps/web/e2e/billing.spec.ts:26` an owner on Free buys Starter through Checkout and then cancels it in the portal; `:49` an admin sees the plan but can't buy; `:64` leaving Checkout without paying changes nothing, and a second try works.
- **Checkout, one at a time:** `apps/server/src/stripe/billing.test.ts:78` the customer is made first, then a Checkout, and paying gives the plan through the webhook; `:381` two owners at once get one customer and one open Checkout; `:215` a second purchase is refused.
- **The portal:** `apps/server/src/stripe/billing.test.ts:98` switching and cancelling through it; `:173` an owner gets Checkout, then the portal; `:192` only owners buy.
- **The webhook:** `apps/server/src/stripe/billing.test.ts:234` a bad signature, an old timestamp, another secret, a changed body and a live-mode event are refused before any work; `:360` a repeat of a done event does nothing; `:370` events in any order end in Stripe's current state, read again from Stripe; `:268` an event for a customer that is no workspace's writes nothing; `:285` a failure answers 500 and the event runs again.
- **The duplicate subscription rule:** `apps/server/src/stripe/billing.test.ts:390` a second subscription is refunded, once even when a run fails halfway, and an older one credited.
- **The nightly check:** `apps/server/src/stripe/billing.test.ts:128` it mends a webhook that never came; `:351` it goes on to the next customer when one fails.
- **Past due:** `apps/server/src/stripe/billing.test.ts:114` the plan is kept while a payment is past due, owners are told once, and it clears once paid; `apps/web/src/workspace/PlanScreen.test.tsx:208` the screen says what each status means.

## Managed AI on the invoice

- **Calendar months to the micro-dollar:** `apps/server/src/stripe/ai-billing.test.ts:79` a renewal on the 17th bills each month that ended, to the micro-dollar, rounded once; `:102` the lines go on through the webhook before it answers `invoice.created`; `:266` a month that ended less than a day ago waits.
- **A repeated `invoice.created` adds nothing:** `apps/server/src/stripe/ai-billing.test.ts:275`; `:322` two servers adding lines to one invoice at once add each once.
- **Proration gets nothing:** `apps/server/src/stripe/ai-billing.test.ts:164` nor does a first invoice, or a customer we don't know.
- **A half-done ledger row:** `apps/server/src/stripe/ai-billing.test.ts:285` is finished without a second line, even after Stripe forgot the idempotency key; `:349` the nightly check gives back a row whose invoice went final without its line.
- **A missed month:** `apps/server/src/stripe/ai-billing.test.ts:190` goes back to unbilled and on the next invoice.
- **The final invoice:** `apps/server/src/stripe/ai-billing.test.ts:112` once a subscription ends, everything left, the month in progress too, is billed and charged; `:222` a declined one is left to Stripe's reminders and the operator told.
- **Comped months never billed:** `apps/server/src/stripe/ai-billing.test.ts:179` nor a workspace's own key.
- **The caps:** `apps/server/src/ai/route.test.ts:573` a paying workspace is held to its admins' limit or the paid default; `:598` a limit above the most is refused; `:587` what we pay for counts in both totals; `:628` comped use stops at the comp budget, paid use doesn't.

## Deleting a workspace and an account

- **Every table purged:** `apps/server/src/deletion/deletion.test.ts:417` every table is purged with its workspace, through a parent, or named with a reason, so a new table without its purge fails; `:187` a workspace deleted over 30 days ago is purged with everything under it.
- **At once, and with Stripe:** `apps/server/src/deletion/deletion.test.ts:128` memberships are removed with the reason, invites and tokens go, devices are told; `apps/server/src/deletion/route.test.ts:96` a paying workspace's subscription ends now, with unbilled AI on a final invoice.
- **The last-owner rule:** `apps/server/src/deletion/deletion.test.ts:346` the only owner of a workspace others are in, guests included, is refused; `:455` a workspace whose only member is its owner is deleted with the account; `apps/server/src/deletion/route.test.ts:188` through the route.
- **Links passed on:** `apps/server/src/deletion/deletion.test.ts:210` links pass to the longest-standing owner, and what the account wrote stays without it; `:252` to an admin where there is no owner; `:534` never to a removed co-owner or a guest.
- **The undo:** `apps/server/src/deletion/deletion.test.ts:163` only the deletion's memberships come back; `apps/server/src/deletion/route.test.ts:135` the operator undoes it, members back on Free, the subscription still ended.
- **A recent sign-in:** `apps/server/src/deletion/route.test.ts:174` deleting an account asks for a fresh sign-in, deleting nothing meanwhile; `:258` a sign-in exactly 10 minutes old is taken, one a moment older isn't.

## Backups and restore

- **Backup and restore in CI:** `deploy/backup/test.sh`, the `backups` job in `.github/workflows/ci.yml`: pgBackRest and restic write to local folders, then restore and compare counts.
- **The sweep's 7 days:** `apps/server/src/backups/files.test.ts:62` a file is deleted only after 7 days unused, counted from when the sweep first found it so; `:121` not if a row came to use it meanwhile; `:129` a file used in between starts its week again.
- **`check-files`:** `apps/server/src/backups/files.test.ts:101` after a restore, what's missing and what nothing names; `apps/server/src/backups/admin.test.ts:45` exits 0 when nothing is missing; `:54` names both kinds and exits 1.
- **Backup alerts:** `apps/server/src/backups/watch.test.ts:57` each kind missed, and why its last run failed; `:71` archiving off or failing, and a write-ahead log too large; `:80` an email when a problem starts, a day later while it lasts, and when it's over; `:182` a run exactly 26 hours old is in time.
- **Telling owners after a restore:** `apps/server/src/admin/restore-notice.test.ts:45` the dry run prints who would be told and sends nothing; `:58` each owner and admin gets one email naming all their workspaces; `:71` the message has no link and asks for nothing; `:99` nobody is told from a restore not yet checked, a drill's copy, or with mail off; `:110` a run again after a failure sends only the rest; `:133` a refusal about the sender or account, not the address, stops it rather than skipping everyone.

### By hand (PR 7b)

- **The bucket check:** pgBackRest and restic against the real bucket, with versioning and Object Lock in governance mode; a delete with the server's key only hides a file. Run with [bucket-check.sh](../../deploy/backup/bucket-check.sh) on 18 December 2026 against staging's B2 bucket. **Result: passed**, after two fixes:
  - B2's web console sets a bucket's default lock in **compliance** mode, with no choice; the check refused it, and the bucket was switched to governance with the `b2` tool. [backup.md](../../deploy/backup.md) now says how.
  - Our Postgres image had no CA certificates, so pgBackRest couldn't verify the bucket's TLS certificate and no database backup could reach a real bucket; CI writes to a folder and never saw it. The image installs `ca-certificates`, and `deploy/backup/test.sh` fails without them.

  Then: the stanza and a full backup in the bucket, the write-ahead log archived, the attachments and the dump through restic, the database (300 of 300 rows) and the attachments (byte for byte) restored from it; with the server's key a delete only hid the file, and removing the locked version was refused with AccessDenied, with or without asking to bypass; the operator's key, which may delete versions, was refused too without the bypass (so the refusals are the lock's), then removed it with the bypass ([decision 0100](../decisions/0100-checking-the-backup-bucket.md)).
- **The restore drill** to a new VM from the bucket alone, following [restore.md](../../deploy/restore.md), with mail off and the Stripe, Slack, AI and Google settings unset. Run on 18 December 2026 ([the record](../drills/2026-12-18.md)); five things the runbook got wrong are fixed in it.
  - Under 2 hours to get back. **Result: passed**, 3 min 25 s from a bare VM. Staging held only a 42 MB database and no attachments, so the next drill, with partners' data, tests the 2 hours properly.
  - Under 15 minutes of writes and files lost. **Result: passed**, none lost. The counts matched production's exactly.
- **A device kept offline across the restore** sends its work afterwards, through the usual checks. Checked on staging itself, restored in place on 19 December 2026, since nobody can sign in to a drill's copy ([the record](../drills/2026-12-19-devices.md)). **Result: passed; the fix it found is made and checked.** An iPhone in airplane mode across the restore sent its page text and its rows, merged with the online browser's; a row the browser made after the moment was gone, and its page text came back from the browser's copy. The phone sent its rows only after the app was closed and opened again; that was fixed ([decision 0103](../decisions/0103-no-shared-worker-on-apple-touch.md)) and checked on the phone the same day: back online after airplane mode and a lock, with the app left open, it sent its row ([the record](../drills/2026-12-19-devices.md#the-fix-on-the-phone)).
- **PowerSync downloading again:** brought up from empty, every device downloads its data again. **Result: passed.** On the drill's copy PowerSync was emptied and filled again from the restored database (132 rows, none stuck); on staging both devices read their rows from the new PowerSync afterwards and showed the same ones.

## The security review

- **The scans in CI,** in `.github/workflows/ci.yml`: `secrets` (gitleaks, every pull request), `dependencies` (OSV-Scanner on the lockfile), `images` (Trivy on our images) and `zap` (a ZAP baseline against the staging stack built in CI, weekly), each failing on a finding not in its allowlist.
- **The review:** [security-review.md](../security-review.md), against ASVS 5.0: of 117 requirements, 93 Met, 8 Partly, 0 Not met, 16 N/A. What is accepted, and why, is under "Accepted, with reasons".
- **Sessions (PR 6b):** `apps/server/src/sessions.test.ts:116` ending another session signs that browser out and tells the page service; `:131` signing out everywhere else, or everywhere; `apps/sync/src/sessions.test.ts:65` a connection closes when its session ends.
- **Sign-in codes (PR 6e):** `apps/server/src/codes.test.ts:88` a code is stored encrypted; `:97` requests are limited per client; `:131` wrong codes are limited per address.
- **Token keys (PR 6f):** `packages/tokens/src/index.test.ts:172` each audience is signed with its own key; `:204` keys are derived the same every time, different per audience and secret; `apps/server/src/oauth/route.test.ts:618` a client's grant types are kept.
- **Malware scanning (PR 6c):** `apps/server/src/attachments/attachments.test.ts:499` an upload with malware is refused and nothing kept; `:567` every upload is refused while the scanner can't check files; `apps/server/src/imports/imports.test.ts:762` an imported file with malware is left out; `apps/server/src/scan/rescan.test.ts:93` a stored file found infected later is marked.
- **Signing out offline (PR 6d):** `apps/web/src/workspace/Workspace.signout.test.tsx:66` signing out offline clears the person's rows and copies; `:85` the server is told once the device is online; `:388` when a session ends, that person's copies go, unsaved ones kept.

## The iOS install test

By hand on a real iPhone:

- the Home Screen install;
- `persist()` granted;
- the local copy surviving 8 days without use.

Run on 18 December 2026 against staging, on a real iPhone driven through iPhone Mirroring from a Mac:

- **The Home Screen install: passed.** In Safari the install note shows at the foot of the page list and stays gone after "Don't show this again" and a reload. Share, then Add to Home Screen offers the name "Decklepad", the icon and "Open as Web App"; the app opens without Safari's bars.
- **`persist()`: passed.** In Safari alone **This device** says the browser may clear the copy, and "Ask the browser to keep it" is refused, with the page saying so. In the installed app it says "The browser will keep it until you remove it." and "You're using the installed app."
- **The phone layout: passed**, with one fix: the page list is a drawer, and comments and history fill the screen. The Comments sheet's "Close" ran into its "Comment" button; they now have a gap.
- **Found and fixed:** the sign-in screen said "a 8-digit code", and now says "a code of 8 digits". The install note said you sign in to the app again, but iOS carried Safari's sign-in over to the app, so it now says you *may* have to.
- **On the phone itself, on 19 December 2026:**
  - **Airplane mode: passed.** The page list and pages opened with no connection, and edits waited under "Waiting to be sent". Sending them afterwards needed the app restarted (the [restore check](../drills/2026-12-19-devices.md)); since [decision 0103](../decisions/0103-no-shared-worker-on-apple-touch.md) they are sent with the app left open ([checked on 19 December 2026](../drills/2026-12-19-devices.md#the-fix-on-the-phone)).
  - **"/" with the on-screen keyboard: passed.** The menu showed near the top of the screen, above the keyboard.
- **Not yet covered:** the icon with the phone in light appearance.

Result: open until the 8-day test is done on the phone itself.

## Moving partners over

- **Comps with `admin plan`:** `apps/server/src/plans/plans.test.ts:321` `admin plan … team --comped-until` sets a comp and shows it; `:116` the operator's comp is on its plan for 12 months.
- **The import check:** `apps/web/check/e2e/check.spec.ts:22` a picked ZIP is checked and its report shown, loading nothing but the page's own scripts; `apps/web/e2e/import.spec.ts:43` a member imports a ZIP into the workspace.
- **The onboarding guide:** [onboarding.md](../partners/onboarding.md).

## Stripe in test mode, and the AI meter

By hand, with Stripe's test keys on staging, on 18 December 2026. Staging ran its restricted key and the webhook endpoint as [sign-in.md](../../deploy/sign-in.md) says: snapshot payloads, the seven events, an API version of the same release as the server's. `admin stripe-setup` made the three products and prices and the portal's settings. A test workspace was linked by hand in the database to a Stripe customer on a test clock, and subscribed to Starter through Stripe's API with its test Visa; the webhook took every event (none left pending). The server's own Checkout wasn't used here; `apps/server/src/stripe/billing.test.ts:78` covers it.

- **A renewal, with a test clock.** **Result: passed.** The clock moved a day past the period's end: Stripe made the renewal invoice ($39) and charged it. The server answered `invoice.created`, `customer.subscription.updated` and `invoice.paid`, and the workspace stayed on Starter with the next period's end.
- **A failed payment, with a test clock.** **Result: passed.** With the card Stripe declines on charges (`4000 0000 0000 0341`), the clock moved past the next period's end: the invoice stayed open after one attempt and the subscription went past due. The server kept Starter, marked it past due (`admin plan`: "Starter, through Stripe (past_due)"), and recorded one past-due notice. The test workspace had no members, so nobody was told; telling owners is covered by `apps/server/src/stripe/billing.test.ts:114`.
- **M6's open check: the monthly AI meter against the provider's own usage report,** a difference over 2% investigated. **Result: passed, with no difference.** Staging ran managed AI on an Anthropic key of its own, used by nothing else, so the provider's report for that key is staging's alone; `AI_MONTHLY_BUDGET` held it to $2. Ten Ask AI requests in one workspace, each of the seven actions at least once, on Claude Opus 5.5: the workspace's usage CSV (the AI screen's **Download as CSV**) listed ten settled requests, 3,411 input and 947 output tokens and no cache tokens, $0.032584 at list price and $0.035848 charged (list price plus 10%). The Claude Console's usage report for the key, which took up to three hours to include them, showed the same 3,411 and 947 tokens on Opus 5.5 and a cost of $0.03, which is what the Console shows to the cent. Each request's list price is its tokens at Anthropic's published $4 and $20 per million, exactly.

Stripe's dashboard has changed since sign-in.md was written: restricted keys are made with **Create secret key** and custom permissions, Refunds come with Charges ("Charges and Refunds"), and invoice items with Invoices. [sign-in.md](../../deploy/sign-in.md) says so now.

## Nothing that works today got worse

All on one Apple M4 Pro, localhost, the end-to-end stack; median / p95 in milliseconds, on 2026-12-17. "Before M7" is e61a444 (M6 complete), from a worktree of its own, run alternately with this branch: before M7, this branch, before M7, this branch.

**The 10,000-page timings** (`pnpm --filter @workspace/web bench:rows`):

| measure | engine | before M7, 1st | this branch, 1st | before M7, 2nd | this branch, 2nd |
| --- | --- | --- | --- | --- | --- |
| join until 10,000 pages are listed | Chromium | 1,034 / 1,110 | 1,037 / 1,071 | 1,029 / 1,034 | 1,012 / 1,045 |
| | Chromium 4× | 1,623 / 1,671 | 1,559 / 1,656 | 1,576 / 1,584 | 1,573 / 1,578 |
| | WebKit | 1,912 / 2,118 | (see below) | 1,837 / 1,937 | 1,841 / 1,877 |
| rename on screen | Chromium | 251 / 254 | 253 / 259 | 253 / 380 | 248 / 370 |
| | Chromium 4× | 668 / 737 | 578 / 835 | 612 / 651 | 586 / 665 |
| | WebKit | 297 / 419 | | 429 / 590 | 422 / 452 |
| server edit on screen | Chromium | 635 / 641 | 642 / 646 | 626 / 671 | 623 / 647 |
| | Chromium 4× | 1,344 / 1,400 | 1,238 / 1,341 | 1,253 / 1,316 | 750 / 1,320 |
| | WebKit | 597 / 621 | | 619 / 649 | 623 / 629 |
| reopen, 10,000 pages listed | Chromium | 466 / 493 | 462 / 479 | 462 / 474 | 454 / 474 |
| | Chromium 4× | 487 / 496 | 467 / 484 | 474 / 478 | 478 / 480 |
| | WebKit | 1,122 / 1,154 | | 1,188 / 1,300 | 1,152 / 1,258 |
| reopen offline, 10,000 pages listed | Chromium | 316 / 320 | 317 / 328 | 318 / 331 | 317 / 319 |
| | Chromium 4× | 336 / 348 | 336 / 352 | 333 / 349 | 338 / 344 |
| removal until no page is listed | Chromium | 1,148 / 1,194 | 1,128 / 1,213 | 1,136 / 1,204 | 1,163 / 1,193 |
| | Chromium 4× | 1,214 / 1,268 | 1,130 / 1,234 | 1,161 / 1,242 | 1,113 / 1,199 |
| | WebKit | 221 / 243 | | 237 / 287 | 231 / 241 |

M7 doesn't change these: no measure is more than 10% slower on this branch, and the differences go both ways. The branch's first WebKit run stopped at its fourth pass when WebKit closed the page, the WebKit flake CI also sees in the end-to-end tests; its three passes before were in line (join 1,671 to 1,859, reopen 1,027 to 1,149). The second pair ran whole. Chromium 4×'s "server edit" median of 750 is not a speed-up: three of its six passes took about 700 and three about 1,300, as every other round's did, and single passes that fast turn up elsewhere, before M7 too (WebKit's 441 before M7; Chromium's 460 and 444 on this branch). WebKit's reopening is slower than M6 measured (1,000 to 1,033) before M7 and on this branch alike, so it's the machine on the day, not M7.

**The editor's 5,000-block page** (`spikes/editor-bench`: `node src/runner/bin.ts 5 5000 4` against `pnpm preview`, Chromium at 4×), alternating as above. The bench's preview port was moved from 4317 to 4327 in both copies, since another program held 4317; nothing else changed. This branch's uncommitted changes don't touch `packages/editor` or the bench, so its HEAD (a730469) was measured:

| | before M7, 1st | this branch, 1st | before M7, 2nd | this branch, 2nd |
| --- | --- | --- | --- | --- |
| first paint, TipTap | 593 / 599 | 581 / 606 | 593 / 605 | 627 / 631 |
| first paint, cached and partly mounted, with `content-visibility` | 27 / 29 | 26 / 30 | 28 / 31 | 29 / 31 |
| interactive, the same | 349 / 354 | 350 / 361 | 357 / 381 | 382 / 386 |
| keystroke to painted frame, top / middle / end | 27 / 34 / 38 | 27 / 32 / 38 | 28 / 35 / 41 | 29 / 37 / 39 |

M7 doesn't change the editor's speed. The first pair matches; in the second, this branch is up to 7% slower, but evenly in every step, decoding and validating included, which M7's changes to the editor (attachments: the malware notice and how uploads are named) don't touch, and its keystrokes at the end are faster.

### Upgrade

What the version before M7 (e61a444, M6 complete) leaves behind after its whole Chromium end-to-end suite, 149 tests passed, then the database copied: 136 workspaces, 231 accounts, 6,221 pages, 5,047 rows and 3 attachments, written by every feature that suite covers. Upgraded with this branch's `pnpm --filter @workspace/db migrate` (0035–0043 applied), then checked on 2026-12-17 by a script run once against it, through this branch's API:

- **Plans:** all 136 workspaces comped Team for 12 months by 0035, each with one change recorded.
- **Every workspace opened:** in each, its first owner, or a member where the old tests made none (79 and 57), signed in with a code and read the account, its sessions, what deleting it would do, AI, tokens, imports and a page-body token, and owners the plan, which says Team, and AI's settings: every answer 200. Each attachment's state answered too, none of them scanned yet, as the nightly rescan finds them.
- **The operator:** `admin plan` reads a workspace, and `admin tell-owners` makes its dry run: 82 owners and admins to tell, nothing sent.
