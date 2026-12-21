# The whole-workspace export: which tests show each item

Each acceptance item from [the plan](workspace-export.md), with the tests that show it. The format itself is covered by `packages/export` and `packages/import` ([decision 0116](../decisions/0116-workspace-export-format.md)), and the import by [decision 0119](../decisions/0119-importing-a-workspace-export.md). `pnpm acceptance-refs` checks that each citation is a test.

## Out and back

- **End to end:** `apps/web/e2e/export.spec.ts:46` exported, downloaded and imported into a new workspace in a browser, the same pages, file, rows and formatting.
- **Through Postgres:** `apps/server/src/imports/export.test.ts:333` the golden workspace exported by the server, imported, and exported again is the same.
- **Large archives:** `packages/import/src/ours/open.test.ts:55` an export of more files than a loose upload may hold is read back; `apps/server/src/exports/zip.test.ts:78` ZIP64 past the old limits, read by the system's `unzip`.

## What an export holds

- **By role:** `apps/server/src/exports/snapshot.test.ts:74` an owner's: the workspace and their own Private pages; `:83` a member's: only their own Private pages; `:130` a guest, someone removed, a stranger and a deleted workspace: nothing; `apps/web/e2e/export.spec.ts:76` a member's, in a browser.
- **Nothing reached indirectly:** `apps/server/src/exports/snapshot.test.ts:144` a row through a relation; `:206` a rollup's value; `:224` a file shown on another page; `:179` a mentioned page's title.
- **No secrets:** `apps/server/src/exports/snapshot.test.ts:189` sessions, invites, links, tokens and keys.
- **The table list:** `apps/server/src/exports/snapshot.test.ts:91` the snapshot runs as a database role that can read nothing else; `:311` a new table or column fails until it is sorted.
- **Files left out:** `apps/server/src/exports/snapshot.test.ts:161` infected, unchecked and missing files, each named.
- **One moment:** `apps/server/src/exports/snapshot.test.ts:252` nothing changed while it is taken shows.
- **Said, not dropped:** `apps/server/src/exports/archive.test.ts:135` a page that can't be read is named, and the rest exported.

## Making it

- **The role, checked throughout:** `apps/server/src/exports/runner.test.ts:153` removed or demoted while it is made; `:169` between the last check and the end; `:187` before a download.
- **Restarts:** `apps/server/src/exports/runner.test.ts:103` a server that died, and one that closed in order; `:267` a server that lost its lease leaves the new one's work alone; `:141` a job that keeps failing is given up.
- **Limits:** `apps/server/src/exports/runner.test.ts:209` two at once across servers; `:223` one at a time and three a day each; `:123` no room on the disk.
- **Cancelling:** `apps/server/src/exports/runner.test.ts:250` here and on another server; `apps/server/src/exports/archive.test.ts:77` the worker stops, and one out of memory fails only its export.

## Handing it over and deleting it

- **The download:** `apps/server/src/exports/routes.test.ts:90` its headers and contents; `:163` the same 404 for anyone else and for a missing one.
- **Deleted:** `apps/server/src/exports/runner.test.ts:287` after a day, on losing the role, and with the account; `:88` when a newer one is ready.
- **The screen:** `apps/web/src/exports/ExportScreen.test.tsx:35` progress and the download; `apps/web/e2e/export.spec.ts:91` still there after closing the tab.
- **`admin export --as`:** `apps/server/src/exports/routes.test.ts:138` what that person would get, recorded; `:191` refusals leave nothing behind; `apps/server/src/admin/admin.test.ts:225` its usage.

## By hand

- **Backups leave exports out:** `deploy/backup/test.sh` puts a file in `exports/`, backs up, restores, and checks it isn't there.
