# M7 PR 7: acceptance

Status: **approved 2026-12-17 with the recommended answers** (split into 7a and 7b; owners and admins are told; the questionnaire kept out of the repo if CSA's terms require it). Where "The review" (before the questions) differs from the sections above it, it wins. It closes [the M7 plan](m7-beta.md)'s seventh pull request: the restore drill on a new VM, the iOS install test, the onboarding guide and security overview for partners, the acceptance list and the demo script. [The task list](../tasks.md) adds the command that emails owners after a restore ("With the drill (PR 7)").

## What can be done now, and what waits for you

Half of PR 7 is checks by hand against things only you have. The other half is code and documents that don't need them.

| Part | Needs from you | Can start now |
|---|---|---|
| The command that emails owners after a restore | nothing | yes |
| The acceptance list (which test shows each item) | nothing | yes |
| "Nothing that works today got worse": the benchmarks again | nothing | yes |
| The onboarding guide and the security overview for partners | nothing; you read them before partners do | yes |
| The questionnaire answers (CAIQ) | nothing; CSA's terms checked first | yes |
| The demo script | nothing | yes |
| The bucket check: pgBackRest and restic against the real bucket with Object Lock | a B2 bucket with versioning and Object Lock, and keys | no |
| The restore drill to a new VM, with its time and loss | the bucket, backups on on staging, a throwaway VM | no |
| The iOS install test | an iPhone | no |
| Stripe in test mode by hand, with a test clock (renewal, failed payment) | Stripe test keys on staging | no |

So **PR 7 splits in two** (question 1):
- **PR 7a, now:** everything in the right-hand "yes" rows. The acceptance list names each hand check, how to run it, and leaves its result open.
- **PR 7b, when you have the bucket, the VM, the iPhone and Stripe's test keys:** the four hand checks, their numbers in the acceptance list, and any fixes they need. M7 is done when 7b merges.

## 1. Telling owners after a restore

Today [restore.md](../../deploy/restore.md)'s last step gives a SQL query for owners' addresses and says to email them. A restore loses every write after the chosen moment, revocations included: a member removed, a token revoked or a link switched off in that window is back.

**`admin tell-owners --restored-to <time>`**:
- **Who:** the owners of every workspace that isn't deleted, whose accounts aren't deleted, one email each, naming all their workspaces. Admins also manage members and tokens, so they're asked about too (question 2).
- **What it says:**
  - the server was restored to the moment given, in UTC and as a plain sentence;
  - anything changed after it is gone, and some of it may come back from devices that were offline;
  - check, in each workspace: members and guests, invite links, tokens and connected apps, and read-only links;
  - each person can end other sessions under This device → Where you're signed in.

  No workspace content, so the message is safe to send to anyone on the list.
- **Dry run first:** without `--send` it prints the count, each address with its workspaces, and the message once; nothing is sent. `--send` sends.
- **Once each:** each sent email is recorded (`meta.restore_notice`: address and restore moment, migration 0043), so running it again after a failure partway sends only the rest. A different `--restored-to` is a new round.
- **Mail:** the sign-in transport (Postmark's transactional stream), since this is about the account's safety, not a notification; development writes to the mail file. It stops at the first failure Postmark doesn't mark as an inactive address, printing how many went, so a rerun resumes.
- **Limits:** `--restored-to` must be an ISO time in the past and after the database's oldest backup point the operator could have chosen (anything older than 35 days is refused as a typo).
- restore.md's step 6 runs it, dry run then `--send`, in place of the query.

**Tests:** recipients (an owner of two workspaces gets one email naming both; deleted workspaces, removed owners and deleted accounts get none; admins as question 2 decides), the dry run sending nothing, the rerun after a failure partway, a bad or future time, the message's text, and the usage line.

## 2. The acceptance list

`docs/design/m7-acceptance.md`, in M6's form: each acceptance item from the M7 plan, with the tests that show it (`file:line`, checked by a script that each line exists and is inside an `it(` block, as M6's was), and the hand checks with their steps and results.

Sections:
- plans and their limits; Stripe; managed AI on the invoice; comped partners;
- deleting a workspace and an account;
- backups (CI's `deploy/backup/test.sh`), then the bucket check and the drill (results in 7b);
- the security review: the scans, `security-review.md` with 93 Met, 8 Partly, 0 Not met, 16 N/A, and what's accepted;
- the iOS install test (7b);
- what moving partners needs: `admin plan` comps, the import check, the onboarding guide;
- **nothing got worse:** M6's timings run again on main (opening 10,000 pages, offline reopen at 4× CPU, the 10,000-row database bench, search) and compared with M6's numbers. A slowdown over 10% is either fixed or written down with its reason before the PR merges.

## 3. For partners

- **`docs/partners/onboarding.md`:** making the workspace (`admin invite … --role owner` and `admin plan … team --comped-until`), inviting the team, importing their export (Markdown, CSV and HTML; what the import screen and the import check show; what doesn't come over), rebuilding databases from CSV, connecting Slack and AI (where it's on), what's comped and until when, how to buy, how to leave (today: Markdown per page; the whole-workspace export is the plan after M7), and who to contact. It names no other product: importers read open formats.
- **`docs/partners/security-overview.md`:** two pages drawn from `security.md` and the review: where data lives, who can see what, sign-in and sessions, uploads and malware scanning, AI and what's sent where, backups and restore targets, the review's result and what's accepted, and how to report a problem. Each claim links to its section in `security.md`.
- **The questionnaire (`docs/partners/caiq.md`):** answers to CSA's CAIQ v4 by question ID, Yes / No / Not applicable with one line and a link, as `security-review.md` cites ASVS without copying it. CSA's terms are checked first. If they don't allow publishing answers keyed to their IDs in a public repository, the answers are kept out of the repo and sent on request (question 3).

## 4. The demo script

`docs/demos/m7-beta.md`, for staging with the Stripe and AI stand-ins locally: a comped workspace and its plan screen; the fourth member on Free refused; buying Team through the stand-in's Checkout; managed AI's month on the invoice; deleting a workspace and restoring it; `admin backups` and `check-files`; signing out offline; an upload with the test virus refused. Each step says what to look for.

## What's needed from you (for 7b)

- **The bucket:** Backblaze B2 with versioning and Object Lock in governance mode, 35 days, and two keys: the server's (write, list, hide; no bypass) and the operator's.
- **Staging's backups on:** `BACKUP_REPO` and the keys in Coolify, then a day of backups before the drill.
- **A throwaway VM** like staging's (6 GB since PR 6c).
- **An iPhone**, about 20 minutes now and a look 8 days later.
- **Stripe's test-mode keys** on staging, then `admin stripe-setup`.

## Not in PR 7

- Vitest 4 (before 2027-03-17) and PowerSync past ws 8.22 (before 2027-01-31): their own PRs.
- The whole-workspace export: its own plan after M7.
- The privacy page's line on backups: it waits for counsel.

## The review

An independent review of this plan changed it as follows.

- **The drill VM must not act on staging's data (the most serious).** With staging's settings, a drill VM's server would run the nightly jobs on a copy of real data: notification email, plan and comp-ending notices, and Stripe's nightly check and final invoices. So:
  - restore.md's drill section and 7b run the drill VM with mail to a file, `STRIPE_*`, `SLACK_*` and the AI keys unset;
  - `tell-owners --send` refuses while `BACKUP_MODE=restore-only`, since that's a restore not yet checked, or a drill.
- **`tell-owners` needs a transport:** `apps/server/src/admin/bin.ts` passes none today. It builds the sign-in one from `config.mail` (Postmark's `outbound` stream, never the notification stream, or the mail file in development). With mail off, `--send` refuses with exit 1.
- **The time check:** the restored database can't know the bucket's retention, and the real risk is a wrong moment, not an old one. `--restored-to` is refused if the database holds writes after it (the newest of `meta.backup_run`, page, row and session changes). It warns if the newest write is more than an hour before it. "In the future" and "over 35 days ago" stay as typo guards.
- **Failures and exit codes:**
  - A 4xx from Postmark for one address (406 inactive, 422 invalid) skips that address and reports it. Only 5xx, 401 and network errors stop the run.
  - A row goes in `meta.restore_notice` only after its send, so a crash between the two means one email twice, never one missed.
  - An advisory lock keeps two runs from racing.
  - Exit 0 when all went or on a dry run, 1 when something was skipped or it stopped, 2 on usage.
  - `tell-owners` goes in the usage line, and `rescan`, missing today, in the doc comment.
- **What a restore brings back that the email doesn't cover:** accounts deleted in the lost window (`auth."user"` is deleted outright) and sessions ended in it, `admin sign-out --all` included. restore.md tells the operator to delete those accounts again and end those sessions, from what they know outside the database (the deletion and access emails sent), with `admin sign-out --all` as the blunt option. The email doesn't go to an account the operator has deleted again, which the tests show with a real deletion, not an account that never existed.
- **The email can't be used for phishing:** plain text, no links, no codes, nothing to reply with, from the sign-in sender. The security overview says it exists and what it never asks for.
- **"Nothing got worse" is what M6 measured:** `bench:rows` (10,000 pages, offline reopen at 4× CPU) and the editor's 5,000-block bench, against M6's numbers. The database bench is run against M3's numbers, where it came from. Search has no bench and is dropped.
- **An upgrade check, as M6 had:** a copy of the database from before M7 (M6's merge) migrated through 0035–0043 and opened in the app, with the checks M6's used.
- **No script checks `file:line` today.** `tools/acceptance-refs` is added: every `path:line` in an acceptance list names a line inside an `it(` or `test(` call, with its three suites. It runs on M6's list too, and in CI.
- **More for the acceptance list:**
  - the drill's targets as pass or fail: under 2 hours back, under 15 minutes lost; a miss is fixed before the beta;
  - the drill's record in `docs/drills/<date>.md`, and the next drill, three months on, in tasks.md;
  - a device kept offline across the restore, sending its work after, and PowerSync downloading again: by hand in the drill;
  - comp expiry: the email two weeks before and the move to Free, with their tests;
  - M6's open hand check, the AI meter against the provider's usage report, done with 7b's Stripe run.
- **A decision record:** 0099, for `tell-owners` and migration 0043.
- **Nothing about partners goes in this public repo:** the drill's record and the PRs hold counts and times only, with no names, workspace ids, addresses or dry-run output.
- **The questionnaire:** pinned to CAIQ v4.0.x after checking CSA's terms. About 260 questions with a shared-responsibility column is more than one line each in 7a. 7a answers the domains partners ask first (data security, identity and access, logging, business continuity, threat and vulnerability management) and lists the rest as open, unless question 3 keeps it out of the repo. `docs/partners` names no other product; the import section stays about open formats.

## As built (PR 7a)

Where this differs from the sections above, it wins.

- **`tell-owners` doesn't refuse changes after the moment.** A restored server has them by the time anyone tells people: the operator's checks, the first full backup, devices sending offline work. So it prints the newest change and warns when that is more than an hour *before* the moment. The typo guards (an ISO time with its zone, not in the future, not over 35 days ago) refuse. The server now reads `BACKUP_MODE`, and both compose files pass it to the server.
- **`tools/acceptance-refs` checks M6's list and M7's.** Lists before M6 cite tests by paths relative to a section, which a repository-wide check can't read. M6's list had 155 of its 284 citations pointing inside a test or past one, since the files moved; each was repointed to the test with the same title in today's file, found exactly once.
- **The questionnaire is in 7b, outside the repo.** CSA's terms allow internal use and require a licence for commercial use, and don't say whether answers keyed by question ID may be published; the questionnaire (CAIQ v4.1, January 2026) is behind a sign-up. Per question 3, the answers stay out of the repo, and they wait for the questionnaire to be downloaded.
- **A bug the acceptance list found:** a guest made a member, offline, into a full workspace was listed under "Couldn't save" as "The change is too large", not with the plan's reason. It now shows the server's words, with a unit test and the end-to-end test the M7 plan promised.
- **Not decided here:** the security contact address, and the partner's contact, in the two partner documents. Both are marked to be set before partners get them.

## Questions

1. **Split PR 7?**
   - *Recommended:* 7a now (the command, the acceptance list with hand checks open, the benchmarks, the partner documents, the questionnaire, the demo), 7b with the hand checks' results when you have the bucket, the VM, the iPhone and Stripe's test keys.
   - The other way is one PR that waits for all of them.
2. **Who `tell-owners` emails?**
   - *Recommended:* owners and admins, since admins can remove members and revoke tokens too, and an admin may be the one who removed someone in the lost window.
   - The other way is owners only, as the M7 plan says.
3. **The questionnaire if CSA's terms don't allow publishing it?**
   - *Recommended:* keep the answers out of the repo, in a file sent to partners who ask, and say so in the security overview.
