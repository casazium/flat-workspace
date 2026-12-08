# 0023: The product's PowerSync streams, publication and token

- Status: accepted
- Date: 2026-12-07
- Evidence: `powersync/`, migration `0007_powersync.sql`, `apps/server/src/powersync.test.ts` and `packages/db/src/powersync.test.ts` (M2 PR 9a)

## Context

The M2 plan ([m2-sync.md](../design/m2-sync.md), "Rows" and "Operations") puts PowerSync in the stack in PR 9. PR 9 is split three ways, as PR 8 was:

- **9a:** the streams for the real schema, what PowerSync may read, its token, and tests against the real service.
- **9b:** the `/powersync` route, the services in `deploy/staging` and `deploy/coolify`, and the end-to-end CI job.
- **9c:** scheduled compaction and defragmentation, with their metric.

Running PowerSync 1.29 against the `app` schema turned up four facts the spike, which used `public`, never met:

- **The publication's name is fixed.** PowerSync replicates from a publication named `powersync`, always (`PUBLICATION_NAME` in its Postgres module). In development, the row-sync spike's Postgres already has one, for its own tables.
- **Tables outside `public` work** when the streams name them with their schema (`app.page`). The client sees them by their bare names.
- **A query may return one table's columns.** Joins only filter. `profile` and `page_share` name no workspace, so they reach a workspace's bucket through a join on its memberships or pages, as separate rows rather than merged into the membership.
- **PowerSync copies a table only when it first starts, or when its streams change.** A table added to the publication while the service runs is never copied.

## Decision

1. **The streams live in `powersync/sync-config.yaml`** at the repository's root, next to `service.yaml`, versioned with the server. There are three streams, as the plan lays out:
   - `member_workspaces`: owners, admins and members;
   - `guest_workspaces`: guests, without other guests;
   - `own_rows`: keyed on the user alone, holding guest rows, their own memberships and profile, and their Private pages.

   Each per-workspace stream uses one subquery for every query, so a workspace costs one parameter result. Columns are always named, never `*`, so a column added later isn't synced until someone decides it should be.
2. **A removed member's Private pages stop syncing to them through a flag on the page, `owner_removed`.**
   - Checking the membership inside `own_rows` would cost a bucket per workspace, and a person may have 1,000 buckets in all.
   - Two triggers keep the flag from the owner's membership, whoever writes it: the upload, invite redemption, or a future admin tool.
   - The triggers rewrite a page only when its flag changes, because every rewrite is an operation PowerSync sends to devices.
3. **Migration 0007 adds the synced tables to the `powersync` publication,** creating the publication if it's missing.
   - The tables are listed by name, never `FOR ALL TABLES`, and never from the `auth` schema.
   - The migration also makes `powersync_role` (replication, no login) if it's missing, and grants it `SELECT` on those seven tables only.
   - A deployment gives the role its login and password (PR 9b). Development and CI already have the role, with a local password, from the spike.
4. **apps/server issues a PowerSync token at `POST /api/powersync/token`.**
   - It names only the account, with its own audience, `flat-workspace-powersync`. A page-body token can't sync rows, and a row token can't open page bodies.
   - Any signed-in account with a name gets one, including an account removed from everything. Its device connects, receives nothing, and empties itself.
5. **The product's own PowerSync service, `powersync-app`,** joins the spike's compose file for development and CI, as the plan says.
   - It runs on port 8090, with its own storage database, beside the spike's service on 8089.
   - It starts after migrating, in CI and in the commands CLAUDE.md lists. CI starts it only when the server's tests run.
   - A migration that adds a table to the publication must ship with a change to the streams, so that PowerSync copies the new table.
6. **`@powersync/node` 1.3.1** (Apache-2.0, already in the lockfile from the spike) is a dev dependency of apps/server, so the streams are tested with a real client. It runs on `node:sqlite`, so there's no native build.

## Consequences

- **The streams test writes to the database PowerSync watches,** under ids unique to its run, and deletes them afterwards. It can't use a fresh database per file as other tests do, so the database must be migrated before PowerSync starts.
- **Rows leave a device within the test's waits:** a share removed, a member removed, a Private page whose owner was removed. Trashed pages sync with when they were trashed.
- **Deliberately breaking each stream rule fails a test,** except one: dropping the guest stream's role filter from its own subquery. That only gives members a second copy of rows they already have, which no device can tell apart.
- **Turbo treats `powersync/` as an input of every suite,** so a change to the streams reruns the tests.
