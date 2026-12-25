# 0063: Re-imports, and folders of pages as databases

- Status: accepted
- Date: 2026-12-11
- Evidence: `apps/server/src/imports/` (`plan.ts`, `earlier.ts`, `reimport.ts`, `bodies.ts`, `write.ts`, `jobs.ts`, `routes.ts`, `read.ts`, `raw.ts`), `apps/server/src/config.ts` (`SYNC_URL`); `packages/db/migrations/0020_reimports.sql`; `packages/tokens` (`page`); `apps/sync/src/server.ts`; `packages/editor/src/yjs.ts` (`replaceBody`); `packages/import/src/folders.ts`; `apps/web/src/imports/`; tests in `plan.reimport.test.ts`, `reimports.test.ts` (with the property tests) and `e2e/import.spec.ts`
- Plan: [M4](../design/m4-import.md), PR 4 of 5 (answers 3 and 4: an edit made in the workspace is never overwritten; a folder whose pages share front matter is offered as a database)

## Context

PR 2 records each item an import writes in `app.import_item` (path, page, source and output hashes, and the hash of the body as written), but refused to import an export a second time. A team moving from another tool exports and imports more than once while they switch, so importing again must update what the export changed, add what's new, and never overwrite what someone changed in the workspace since. The plan also asks for a folder of Markdown pages with shared front matter (a reading list, a set of meeting notes) to become a database.

## Decision

- **An export imported again is matched by its name** (the source key) in the workspace; a Private import keeps its records apart, under its owner ([decision 0110](0110-private-import-records.md)). A job reads what earlier imports of that name wrote and how it stands now (`loadEarlier`). The result is saved beside the upload when the job starts, so the job plans the same way however often it resumes. A path written before keeps its page or database.
- **What a re-import does with each file:**
  - **Unchanged** (same source hash; for a folder, same output): skipped.
  - **New**: written as on a first import, after what's already in its parent.
  - **Changed page not edited since:** its body is replaced through the page service, and its title follows, unless it was renamed here ([0153](0153-names-kept-on-reimport.md)).
  - **Changed page edited since:** left as it is, title and all, and reported. The preview lists it, and the member may have the export's version imported as a new page beside it, titled "… (imported again)". Its record stays as it was, so the next re-import offers it again.
  - **In the trash, or written as the other kind** (a page now a table): left and reported, with what's inside it. What went there when its import was taken back is made anew ([0154](0154-taking-an-import-back.md)).
  - **Gone from the export:** kept and reported.
- **"Edited since" compares body hashes over the normalized document** (`bodyHashOf`: the canonical JSON of the parsed document). The current body is decoded from its stored snapshot and updates for the preview, and read from the live document when the body is replaced. The comparison is made again at the moment of replacing, inside the page's own connection, so an edit made between the preview and the job still wins.
- **Bodies are replaced through the page service, as the member importing.** The server opens the page with a token that names that one page (`page` in `packages/tokens`; the page service refuses it for any other with 4403). It applies the change with `replaceBody` in `packages/editor` (how it pairs blocks: [decision 0070](0070-pairing-blocks.md)) and waits for the save. So the page's access is checked as for the member's own edits, the update gate checks the change, and anyone with the page open sees it at once. The server finds the page service at `SYNC_URL` (default `ws://127.0.0.1:4322`; `ws://sync:4322` in the deploy compose files). A page the service refuses or doesn't answer for in 30 s is reported as not updated, and its title isn't changed.
- **Tables:**
  - **Rows** are matched by position and title, then by title alone in order; a folder's rows by their pages.
  - **Changed cells** are sent as per-cell patches (M3's per-property merge). Just before each batch, the writer reads the rows' current cells. A cell that differs from what the import wrote last time was changed in the workspace, so it's dropped from the patch and reported. A row deleted or in the trash is left.
  - **New rows** go after the last row. Rows gone from the export are kept and reported.
  - **Columns** imported before keep their property and their reading, and are read for the property as it is now: a select by option name, a number or date column found as text this time by its type's plain reading. A cell that no longer reads that way keeps its value and is counted in the report.
  - **Percentages** (added 2026-12-25): `45%` is stored as 0.45, and the record notes whether a number column was written with the sign (`percent`). `45%` and `45` aren't the same number, so a column written with the sign doesn't take a number without it, nor a plain column one with it; such cells are left and reported. A plain column that someone here shows as percentages takes both.
  - **Percentages imported before this** were stored as 45, which the app shows as 4,500%, with no note. Importing the file again, once anything in it has changed, puts right the rows still in it, but for cells edited here. An unchanged file is skipped as before. A column changed here to plain numbers in the meantime is left as it is and reported, since nothing tells what its 45 was.
  - **A column deleted or retyped in the workspace** is left out and reported, and stays in the record. A new column gets a new property after the last one, read as the member chooses.
  - What each row was written with is kept in `app.import_row` (migration 0020), and each database's columns in `import_item.columns`.
- **Folders as databases** (`folderDatabases` in `packages/import`; pure, so the preview and the writer agree):
  - **What qualifies:** a plain folder (no index page) of at least 2 Markdown pages, none with pages of its own, every one with front matter, and keys mostly shared. Keys in at least half the pages must be at least half of all keys, and every page must have one of them.
  - **What it becomes:** the folder becomes the database and each page a row, its front matter the cells and its text the row's body. The database keeps the folder's id and each row its page's id, so links still land.
  - **The choice:** the preview offers it as a database by default, with a choice of pages instead. On a re-import it stays what it was.
- **The preview of a re-import** says what will change, be added and stay unchanged, lists the edited pages to import beside, and what's kept. Database choices made before can't be changed: the start route refuses a title, a column reading or `as` that differs from what was written.
- **The result** counts pages and rows updated, and what was unchanged.

## Alternatives considered

- **The export wins:** simple, but it loses work done in the workspace, which is what the plan's answer 3 rules out.
- **Writing bodies straight to the page tables:** an open editor wouldn't see the change until it reconnected, and the update gate wouldn't check it. Going through the page service keeps one way into a page body.
- **A service identity for the import:** the replacement would need its own access rules. Connecting as the member importing, with a token for one page and one minute, reuses the member's.
- **Matching rows by a key column:** exports rarely have one the member would know to pick. Position plus title covers rows edited in place, and title alone covers rows moved.
- **Re-planning a job from the live workspace on each resume:** a resumed job could plan differently from its first batches. The earlier state is saved with the job.

## Consequences

- Importing the same export twice leaves the workspace as it was, and a re-import never overwrites a page edited or a cell changed in the workspace: property tests over random exports hold both (`reimports.test.ts`).
- A page edited since stays "changed in both places" until its export stops changing or the member imports it beside. Merging the two bodies is left for later.
- The page service is now needed for re-imports that change a page. Without it, such pages are reported as not updated and the rest is written.
- Images in a replaced body are stored again under the job's ids, even if the body then turns out to be edited since. The storage sweep doesn't remove them, since an attachment row names them.
