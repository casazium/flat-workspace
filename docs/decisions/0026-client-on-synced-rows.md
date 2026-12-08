# 0026: The web app reads its pages from synced rows

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/rows/`, `apps/web/src/workspace/Workspace.tsx`, `apps/web/e2e/rows.spec.ts` (M2 PR 10a)

## Context

Until now the sidebar, the trash and the people mentions can name came from apps/server's M1 routes (`GET /api/pages`, `GET /api/members`), and opening offline used a localStorage snapshot of one workspace's page list. [m2-sync.md](../design/m2-sync.md) ("The client") moves all of these to PowerSync's device database, using `@powersync/web` ([decision 0017](0017-powersync-web-client.md)) and the streams in `powersync/sync-config.yaml` ([decision 0023](0023-powersync-streams.md)). This pull request is read-only. Writes through PowerSync's upload queue are PR 10b, and the Private section and switching workspaces are 10c.

## Decision

1. **Reads come from the device; writes still go through apps/server.** Creating, renaming, trashing and restoring a page still call M1's routes. The change then comes back through PowerSync. A page just created is shown as "Opening…" until its row arrives, rather than as missing. Guests see the pages shared with them (`guest_page`), read-only, with no controls to create or trash pages, since M1's routes refuse them.
2. **One database per user and install** (decision 0006, condition 5): `fw-rows:<user>:<install>.sqlite` on IndexedDB storage (`IDBBatchAtomicVFS`; the origin-private file system still waits on the iOS checks). The install id is a random id kept in localStorage.
3. **The queries are plain SQL in `rows/queries.ts`.** They run on PowerSync's SQLite in the browser, and on `node:sqlite` in tests, over tables shaped like PowerSync's views. A test checks the local schema against `sync-config.yaml`, column for column.
4. **Purge by reconciliation.** After each completed full sync (never before the first one), and whenever apps/sync closes a page with 4403, the app deletes every page copy of this user's whose page isn't anywhere in their synced rows, in any workspace. Copies of trashed pages stay, since a member can restore them.
5. **Rows databases are swept on every load.** Signing out empties the user's rows at once (`disconnectAndClear`) and asks IndexedDB to delete the file. In Chromium, PowerSync's shared worker keeps the file open until the page goes, so the delete waits. Every load therefore deletes every rows database except the one it opens: all of them when nobody is signed in, or when the account is in no workspace. A member removed while the app was closed thus finds nothing of the workspace on the device.
6. **The snapshot holds who signed in last** (`fw1:user`: id and name), not a page list. The workspace opened last is kept per user (`fw1:workspace:<user>`). A workspace an invite just joined is kept for the next person to open the app, once, and opens before the user's own last choice. M1's snapshot key is deleted on sight.
7. **SQLite's encryption builds (`mc-*`, about 3.8 MB) are left out of the offline shell's precache.** PowerSync loads them only with an encryption key, which the app never sets.
8. **The end-to-end stack runs its own PowerSync** (`powersync-e2e` on :8091, compose profile `e2e`), which replicates the stack's `flat_e2e` database. On each run the stack removes the container, drops the database's replication slot, makes the database and PowerSync's storage again, migrates, then starts PowerSync. The development PowerSync (:8090) never sees test data, and CI's e2e job needs only Postgres.

## Consequences

- An open page can close in two ways when access goes: apps/sync's 4403 (the "no access" status) or its row leaving the device (the page is no longer in the sidebar). Whichever comes first wins, so the end-to-end tests check that the page closes, not which message shows.
- Until 10b, guests can read but not change anything, and members' changes need the network, as in M1.
- The read-only and two-way paths can't drift silently. A column added to a stream fails `rows/schema.test.ts` until the device schema declares it.
- `GET /api/pages` and `GET /api/members` are no longer used by the web app. They go in PR 13 with the rest of M1's routes.
- On CI's Linux WebKit, each page load after the first in a browser context spends about 13 s instantiating SQLite's WebAssembly for PowerSync, against 0.2-0.4 s for the first load. A probe on CI timed each step of the open: fetching the file, opening the database and its first statements take milliseconds, and the time is the same with the service worker blocked. WebKit on macOS and in a Linux container off CI doesn't show it. Pages wait for their rows, so the WebKit project waits up to 45 s per step and 180 s per test.
- A page opens only once its row is on the device, so how fast it opens depends on how fast PowerSync's database opens and syncs. Opening a page before its row arrives would hide that, but reconciliation could then delete the open page's local copy if a full sync completes before the row has replicated. It needs reconciliation to spare the open page until apps/sync refuses it, so it's left for a later PR.
