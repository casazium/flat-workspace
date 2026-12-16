# 0088: Plans and their limits on the server

- Status: accepted
- Date: 2026-12-16
- Evidence: `packages/schema/src/plans.ts`; `packages/db/migrations/0035_plans.sql`; `apps/server/src/plans/` and `plans.test.ts`; `apps/server/src/accounts.ts` (`redeem`), `apps/server/src/upload/apply.ts` (`seatFor`), `apps/server/src/attachments/attachments.ts`, `apps/server/src/imports/jobs.ts` and `write.ts`, `apps/server/src/ai/settings.ts`; `apps/sync/src/history.ts`; `apps/web/src/workspace/PlanScreen.tsx`, `Members.tsx`, `Inbox.tsx`; `apps/web/e2e/members.spec.ts`
- Plan: [M7](../design/m7-beta.md#plans-and-their-limits), "Plans and their limits", PR 1

## Context

Until now plans existed only in the pricing calculator. Every workspace could have any number of members, stored up to `WORKSPACE_STORAGE_GB`, kept 30 days of history (`HISTORY_DAYS`, stamped on each version by the page service) and used managed AI. M7 sells flat plans, so the server has to know which plan a workspace is on and hold it to that plan's limits, before Stripe (PR 2) can change plans.

## Decision

- **One module says what each plan allows**: `@workspace/schema/plans`. The server enforces it, and the web app shows it and prices it in the calculator, which now reads its plans from there.

  | | Free | Starter | Team | Business |
  | --- | --- | --- | --- | --- |
  | Members (guests don't count) | 3 | 10 | no cap, fair use to 100 | no cap |
  | Storage | `WORKSPACE_STORAGE_GB` (2 GB) | 50 GB | 250 GB | 1 TB |
  | History | 7 days | 30 days | a year | a year |
  | Managed AI | no | yes | yes | yes |

- **Which plan a workspace is on** is `app.workspace_plan`: the plan, where it came from (`free`, `stripe`, `comped`), and a comp's end. A workspace without a row is on Free, and so is one whose comp has ended, from that moment: `app.workspace_plan_at` and `planOf` both say so before the nightly run records it.
- **Every change is logged** in `app.workspace_plan_change`, with the history the plan allowed then, whatever made it: the operator, a comp's end, the migration, and Stripe from PR 2. `made_by` also allows `check`, which nothing writes yet: it is for PR 2's nightly check against Stripe. The log keeps its own copy of the days, so changing a plan's limits later doesn't rewrite the past.
- **Members:** the cap is checked wherever someone becomes a member, under the workspace's access lock that both paths already took.
  - Redeeming an invite is refused with a 409 that names the plan and its cap.
  - Making a guest a member, or bringing a removed member back, through the upload queue is refused as `too_large` with the same words, so a change queued offline shows them under "Couldn't save".
  - Guests never count, and changes among members need no seat.
  - Making an invite link isn't refused, since a link names nobody. The invite screen says how many seats are left, counted from the members on the device.
  - `setPlan` takes the same lock, so a join never counts seats against a plan being changed.
- **Storage:** each quota check (an upload, an import's declared file, an import's written attachment) reads the plan inside its own locked transaction. The number the routes are given is Free's, from `WORKSPACE_STORAGE_GB`, so whoever runs the server can still set it.
- **History expires at prune time, from the log:**
  - `app.workspace_history_days(workspace, at, free days)` is the longest history the workspace had on any day in the 90 days before `at`: the plan in force when the 90 days began, or any plan it moved to since.
  - Listing, reading and the nightly prune all use it. So an upgrade lengthens history at once, versions already kept included.
  - After a downgrade, a lapsed payment or an ended comp, nothing older goes for 90 days. A plan bounced to Free and back, as a webhook mistake would, deletes nothing.
  - The page service no longer stamps `expires_at`. The column is dropped and `HISTORY_DAYS` is gone. The page service stamps nothing; its history module reads only Free's days from the plans module, for a workspace with no log.
- **Over a limit, nothing is deleted** except history after its hold. New members aren't let in above the cap, uploads and imports above the quota are refused, and managed AI stops.
- **Managed AI on Free:**
  - `readSettings` reads the plan with the AI settings, so every request (inline, chat, the status) is refused with a new code, `plan`, when it would use managed AI on a plan without it. A workspace's own key or endpoint still works.
  - The AI screen shows managed AI as "not on the workspace's plan".
- **Notices:** a new notification kind, `plan`, for owners and admins, about the workspace rather than a page, like `ai_limit`.
  - The nightly run tells them once of each limit passed (`members`, `fair_use`, `storage`, `ai`). A limit the workspace is back within is forgotten (`app.plan_notice`), so passing it again tells them again.
  - Managed AI stopping is told only to a workspace that once had a plan with it: a new Free workspace never did.
  - They are also told when versions will go within 14 days (`history:<day>:<days>`), each drop in that time on its own: after Team, Starter and Free a few days apart, the second drop is told in time too. Owners are emailed about each, since it deletes something. The email goes through the notification stream; a failed email is logged and not retried, the notice stays in the inbox, and the other owners are still emailed.
  - The day named is UTC's, as the server counts it, so west of UTC versions can go on the evening before. A comp ending at midnight UTC is shown as free through the day before.
  - One workspace's failure is logged and the others are still checked. Each nightly step (comps, notices, the prune) runs whether or not the one before failed.
  - `admin plan` runs the limit check for its workspace at once. It leaves versions about to go to the nightly run, which can email owners about them.
- **The nightly order:** first comps that ended are recorded, at the moment they ended, so the hold runs from then. Then the notices, then the prune.
- **The operator:** `admin plan <workspace> [plan] [--comped-until YYYY-MM-DD]`.
  - With no plan it shows the current one.
  - A paid plan set this way is comped, for 12 months unless a date is given. Free ends any comp.
  - A workspace paying through Stripe is refused: its plan changes there.
- **The plan screen** (`/plan`, linked as "Billing", for owners and admins) shows:
  - the plan and a comp's end
  - each limit and what the workspace uses of it
  - the history kept for now during a hold
  - what it's over, each with how to fix it

  Buying comes in PR 2. The sidebar link isn't called "Plan" because a page may well be, and the sidebar lists both.
- **Staging's workspaces** become comped Team for 12 months from the migration, as partners were promised (question 2).
- **Tests:** tests about other things put their workspaces on comped Team (`ensureWorkspaceOn` in the server, the `plan` argument of e2e's `newWorkspace`), so they aren't held to Free's three members and its lack of managed AI.

## Consequences

- New workspaces made with `admin invite` start on Free: 3 members, 7 days of history, no managed AI. The operator comps partners with `admin plan <workspace> team`.
- Every history read and the nightly prune evaluate a small function over the plan log. The log has a row per change, and the prune works it out once per workspace.
- `HISTORY_DAYS` is gone from both deploys and is ignored if still set. `WORKSPACE_STORAGE_GB` is now only Free's quota. Set above 50, it gives Free more than Starter, so moving up would lower the quota. It isn't clamped, since an operator may want that on a self-hosted install.
- The 90-day hold is written both in the migration's SQL and as `HISTORY_HOLD_DAYS`. A server test pins the two together.
- PR 2 adds the `stripe` source, writing `workspace_plan` and the log from webhooks. The comp-ending email and notice also come with PR 2; until then, a comp ends with the in-app notices about what it's over.
- No dependency is added.
