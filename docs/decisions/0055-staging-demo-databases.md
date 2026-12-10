# 0055: Staging's demo databases, and a first storage measure that waits for PowerSync

- Status: accepted
- Date: 2026-12-10
- Evidence: the Coolify stack run on a laptop as Coolify runs it ([deploy/coolify](../../deploy/coolify/README.md#try-it-on-a-laptop)).
  - `apps/server/src/admin/demo-databases.ts`, tested in `demo-databases.test.ts`.
  - `apps/server/src/compaction.ts` (`STARTUP_RETRY_MS`), tested in `compaction.test.ts`.

## Context

Staging is for design partners to try the product. Its seed made demo pages only (M1), so a partner's first look showed nothing of M3's databases. Running the stack as Coolify does also found that on a fresh deployment the server starts before PowerSync has made its storage tables. The server's first measure of PowerSync's storage failed, the next was at 04:00 UTC, and until then `/api/health` showed no PowerSync figure. The deployment check reads that as a fault.

## Decision

1. **`admin seed-database <workspace-id>`, in the server container, adds two demo databases.**
   - **Projects:** three rows with a status, a due date and a checkbox, a table view and a board grouped by status, and a rollup summing its tasks' hours.
   - **Tasks:** six rows with hours, a checkbox, a link to their project, and a formula, `IF(Done; 0; Hours)`.

   It lives in `apps/server`, not beside the page seed in `apps/sync`, because the server computes the formulas' graph status, which a guest's device needs (decision 0053). The command writes what an upload would: each property checked against `@workspace/schema`, the formula checked as an upload's is, a mirror for each link, and the graph status computed. All of it is in one transaction. It refuses a workspace that already has live, workspace-section databases named Projects or Tasks.
2. **A failed first measure is retried every minute, for an hour at most.** After a success, or an hour of failures, only the daily schedule remains.

## Consequences

- A partner's workspace can show a table, a board, a relation, a rollup and a formula from the first visit.
- On a fresh deployment, `/api/health` shows the PowerSync figure within a minute of PowerSync's first start.
- The demo formula is valid only in the stored form, whose separator is `;`; a check before writing keeps a broken one out. The 10,000-row bench's formula (decision 0054) was written with `,`, which the evaluator tolerated but an upload would refuse; it is fixed too.

## Alternatives considered

- **Seed databases from `apps/sync`.** It would need the server's graph status code, or leave guests' formulas "calculating" until an upload or a restart.
- **Seed through the upload endpoint as a signed-in owner.** Truer to a person's writes, but the seed would need an account and a session token; the direct writes are checked against the same rules.
- **Make the server wait for PowerSync at start.** Compose can't order them: PowerSync depends on the setup the server also runs, and the server must answer health checks before PowerSync is up.
