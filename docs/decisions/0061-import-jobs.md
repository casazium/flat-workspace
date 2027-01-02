# 0061: Import jobs: read on the server, written in batches as uploads by the member who imports

- Status: accepted
- Date: 2026-12-11
- Evidence: `packages/db/migrations/0019_imports.sql`; `apps/server/src/imports/` (`plan.ts`, `jobs.ts`, `raw.ts`, `read.ts`, `write.ts`, `runner.ts`, `routes.ts`) and `app.ts`, `bin.ts`, `upload/apply.ts` (`within`), `attachments/attachments.ts`; `apps/sync/src/body.ts`; `packages/import/src/index.ts`
- Plan: [M4](../design/m4-import.md), PR 2 of 5 (answers 1, 3 and 5: read on the server; re-imports by source key; any member, one job per workspace)

## Context

The import check reads an export in the browser and shows what would carry over; M4 makes it real. The plan settles where the export is read (on the server, in a job that survives a closed tab, with the upload deleted when the job ends) and who may import (any member, where they can add pages). What remained was how a job writes: thousands of pages, rows and images, into a workspace people are using, with the same permission rules as everything else, surviving a restart without writing anything twice.

## Decision

- **A job is a row**, `app.import_job`: workspace, the member who started it, destination (under a page, at the top level, or their Private section), a source key naming the export, state (`uploading`, `reading`, `ready`, `writing`, then `done`, `failed` or `cancelled`), the preview, the member's choices, a cursor over the batches, the result, and a lease. A partial unique index allows one open job per workspace.
- **Uploads come in pieces** of at most 8 MB per request (`PUT /api/imports/:id/files?path&offset&size`, `application/octet-stream` only), each starting where the file stands, so a dropped connection resumes; a piece out of order gets a 409 with where the file stands. A file is declared with its size at its first piece, within the importer's limits (5,000 files, 500 MB), and counted against the workspace's storage from then on, under the lock attachment uploads take; an editor upload counts open imports too. Raw files live under the attachments volume's `imports/<job>/`, named by the hash of their path.
- **Reading is the check's own code** (`runCheck` with Node's worker pool), so a ZIP, a folder or loose files read the same as in the check, at Node's limits. Attachments aren't read then, only counted; their bytes are read once, when stored. The reader keeps a journal file in the job's folder: a server that goes down reading a file leaves it out when it reads the job again, and the report says so.
- **The preview** is the readers' report, counts, and each table with its columns (type, confidence, candidates) and default choices: the inferred types, the first text column as the rows' titles. A table past a database's 50,000 rows is refused there, with the reason. The member may set a column to text or choose another title column; the start route refuses anything else. Other readings (grouped numbers, currency, dates by locale) come with the import screen in PR 3.
- **The plan is pure and deterministic** (`planImport`): every workspace id is the importer's id hashed with the job's id (a table's rows since have ids in their order, [0210](0210-imported-rows-ids-in-order.md)), so two imports of one export never collide, and links between imported pages are written with their final ids from the start. The plan's separate linking pass isn't needed: a link to something the job won't write (a refused table) becomes text saying so. Pages go parents first, 200 to a batch with their bodies; a table's database page, properties and view are one batch, then its rows 250 to a batch (each a `page` and a `row_values` operation). Front matter on a page becomes a two-column table at its top.
- **A batch is an upload** (`applyUpload`) with the member as the writer, so every page, property, view and cell goes through the same access rules and value checks as the member's own edits. Operation ids are fixed per item (`page.<id>`, `row.<id>`), so the write ledger knows a resent operation. A new `within` hook runs inside the upload's transaction: it writes the bodies of the pages the batch made (checked as the sync service's gate checks a whole document, `storedBody`), stores the batch's attachments under the quota lock, records each item in `app.import_item` for re-imports, and moves the job's cursor. A page and its body, an attachment and its row, and the cursor commit together or not at all.
- **Stopping**: a refused operation (the member was removed, lost the destination, or the account is gone) rolls the batch back and fails the job, saying how much was written. A cancel takes effect at the next batch: the batch's transaction checks the job is still `writing` and at that cursor, so neither a cancelled job nor a server with an out-of-date view of it writes anything. Anything else that goes wrong fails the job with a message that says it was the server.
- **Running**: one runner per API process claims jobs in `reading` or `writing` whose lease (2 minutes, renewed every 30 seconds) is free, at start, on every read or start request, and every minute. A server that stops lets its lease go; a job left reading is read again, and a job left writing resumes at its cursor. Bulk row writes are reported for PowerSync's compaction, as uploads' are.
- **Afterwards**: an ended job's upload is deleted at once. A daily sweep cancels jobs left uploading or ready for 7 days, deletes upload folders no open job owns, and deletes ended jobs' records after 30 days; what they made keeps its `import_item` records.
- **Re-imports are refused** until PR 4: a source key the workspace has imported before gets a 409.
- **Who**: members only; guests can't import. The member who started a job uploads to it and starts it; owners and admins see every job in their workspace and may cancel any; anyone else gets the same 404 whether the job exists or not.

## Alternatives considered

- **Writing rows directly, as the demo seeding does**: faster, but a second set of permission and value rules to keep in step with uploads, and the plan requires the importer's own access per batch.
- **Random ids recorded in a map**: the map would have to be stored and kept consistent across restarts; hashing the job's id with the importer's gives the same ids for free and makes a resumed batch identical to the first try.
- **A separate linking pass after all pages exist**: needed only if ids weren't known before writing. With every id known up front, links are written final.
- **A queue service or worker process**: more to deploy. A lease on the job row lets several API servers share the work if there are ever more than one.
- **One transaction for the whole import**: would hold locks on the workspace for minutes and lose everything on a crash.

## Consequences

- Imported pages appear in batches as the job runs; a member watching sees the tree fill in.
- Each batch loads the workspace's page tree to check access, as an upload does; at 10,000 pages that's the cost to measure in PR 5's timings, with the plan's fallback (write in Private first) if it's slow.
- Writes of one file's piece are serialized in the process; two API servers taking pieces of the same file at once could interleave them. There is one API server today.
- A batch that crashes the server every time would be retried at every restart; nothing counts attempts yet.
- Attachments too large to store (over 25 MB), missing, or past the quota at write time are listed in the result and their blocks show as unavailable; the job still finishes.
