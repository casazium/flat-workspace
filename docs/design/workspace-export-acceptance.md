# The whole-workspace export: which tests show each item

Each acceptance item from [the plan](workspace-export.md), with the tests that show it. The format itself is covered by `packages/export` and `packages/import` ([decision 0116](../decisions/0116-workspace-export-format.md)), and the import by [decision 0119](../decisions/0119-importing-a-workspace-export.md). `pnpm acceptance-refs` checks that each citation is a test.

## Out and back

- **End to end:** `apps/web/e2e/export.spec.ts:46` exported, downloaded and imported into a new workspace in a browser, the same pages, file, rows and formatting.
- **Through Postgres:** `apps/server/src/imports/export.test.ts:333` the golden workspace exported by the server, imported, and exported again is the same.
- **Large archives:** `packages/import/src/ours/open.test.ts:55` an export of more files than a loose upload may hold is read back; `apps/server/src/exports/zip.test.ts:78` ZIP64 past the old limits, read by the system's `unzip`.

## What an export holds

- **By role:** `apps/server/src/exports/snapshot.test.ts:75` an owner's: the workspace and their own Private pages; `:84` a member's: only their own Private pages; `:140` a guest, someone removed, a stranger and a deleted workspace: nothing; `apps/web/e2e/export.spec.ts:76` a member's, in a browser.
- **Nothing reached indirectly:** `apps/server/src/exports/snapshot.test.ts:154` a row through a relation; `:216` a rollup's value; `:235` a file shown on another page; `:189` a mentioned page's title.
- **No secrets:** `apps/server/src/exports/snapshot.test.ts:199` sessions, invites, links, tokens and keys.
- **The table list:** `apps/server/src/exports/snapshot.test.ts:92` the snapshot runs as a database role that can read nothing else; `:381` a new table or column fails until it is sorted.
- **Files left out:** `apps/server/src/exports/snapshot.test.ts:171` infected, unchecked and missing files, each named.
- **One moment:** `apps/server/src/exports/snapshot.test.ts:322` nothing changed while it is taken shows.
- **Said, not dropped:** `apps/server/src/exports/archive.test.ts:136` a page that can't be read is named, and the rest exported.

## Making it

- **The role, checked throughout:** `apps/server/src/exports/runner.test.ts:157` removed or demoted while it is made; `:173` between the last check and the end; `:191` before a download.
- **Restarts:** `apps/server/src/exports/runner.test.ts:105` a server that died, and one that closed in order; `:311` a server that lost its lease leaves the new one's work alone; `:145` a job that keeps failing is given up.
- **Limits:** `apps/server/src/exports/runner.test.ts:221` two at once across servers; `:235` one at a time and three a day each; `:127` no room on the disk; `apps/server/src/exports/runner.test.ts:296` or too little left while it is made; `apps/server/src/exports/snapshot.test.ts:263` the size it is checked against.
- **Memory:** `packages/export/src/workspace/write.test.ts:170` few databases' rows held at once, however many there are.
- **Cancelling:** `apps/server/src/exports/runner.test.ts:262` here and on another server; `apps/server/src/exports/archive.test.ts:77` the worker stops, and one out of memory fails only its export; `apps/server/src/exports/snapshot.test.ts:285` a query under way stops.

## Handing it over and deleting it

- **The download:** `apps/server/src/exports/routes.test.ts:94` its headers and contents; `:167` the same 404 for anyone else and for a missing one.
- **Deleted:** `apps/server/src/exports/runner.test.ts:331` after a day, on losing the role, and with the account; `:90` when a newer one is ready.
- **The screen:** `apps/web/src/exports/ExportScreen.test.tsx:35` progress and the download; `apps/web/e2e/export.spec.ts:91` still there after closing the tab; `apps/web/src/exports/ExportScreen.test.tsx:105` a ready one stays while a newer one is made or fails.
- **`admin export --as`:** `apps/server/src/exports/routes.test.ts:142` what that person would get, recorded; `:195` refusals leave nothing behind; `apps/server/src/admin/admin.test.ts:228` its usage.

## By hand

- **Timings on staging, 21 December 2026:** a made-up workspace of 1,000 pages, 200 images and 10,000 rows (2,000 with bodies), with 200 comments, a relation, a formula and a rollup: 3,210 files, a 37 MB ZIP. Timed by hand:

  | Step | Took | Target |
  | --- | --- | --- |
  | Import | about 2 minutes | under 4 minutes |
  | Export | about 20 seconds | under 2 minutes |

  Exported again on a development machine, every page, row, relation and file came back. Memory as the workspace grows wasn't measured on staging.
- **Backups leave exports out:** `deploy/backup/test.sh` puts a file in `exports/`, backs up, restores, and checks it isn't there.
