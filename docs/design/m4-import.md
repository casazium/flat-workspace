# M4 plan: importing open formats into a workspace

Status: **approved (2026-12-10).** The product owner took the recommended answer to every question below. Milestone M4 of [proposal v3](../research/proposal-v3.md) ("Import from open formats"). It builds on [the readers](open-format-readers.md) ([0008](../decisions/0008-import-parsers.md)), [the import check](import-check.md) ([0057](../decisions/0057-importer-in-the-browser.md)–[0059](../decisions/0059-the-check-page.md)), M2's sync and permissions ([m2-sync.md](m2-sync.md)) and M3's databases ([m3-databases.md](m3-databases.md)).

## Goal

A team moves its content in: it drops an export (a ZIP, a folder or files) of Markdown, CSV and HTML, sees what will carry over, confirms how its tables become databases, and gets pages, databases, rows and images in the workspace, with links between them working. Importing the same export again while the team is moving over adds what's new and changes what changed, without duplicating anything or overwriting edits made since.

**Acceptance (from the proposal):** Markdown, CSV and HTML import; fidelity targets met on in-house golden files (every CommonMark and GFM construct mapped, CSV column types right in 95% of test files, nothing dropped silently); idempotent re-runs. Plus the proposal's import acceptance: golden files covering every MVP block and property type in each format, and the import check run on at least 10 partner uploads with their permission (the last is the partner programme's work, tracked here, not code).

## What already exists

- **Readers** (`packages/import`): Markdown with front matter, HTML and CSV into one intermediate form (`ImportBundle`: pages with our ProseMirror documents, databases with typed columns and their confidence, attachments, and a report of every construct as exact, approximate, skipped or failed). Parsing runs in a worker pool with memory, stack and time limits; every limit is in `LIMITS`. Page and block ids are deterministic per path, and every page and database carries `sourceHash` and `outputHash` for re-imports.
- **ZIPs and folders**: safe streaming ZIP reading with size counters, folder walking and noise filtering (`archive/`), and a journal that skips a file that crashed the last run.
- **Fidelity**: per construct and format, ratcheted per fixture in CI. Today: Markdown 0.85, HTML 0.72, CSV 0.83; CSV column types right in 45 of 45 files.
- **The import check** at `/check/`: the same importer in the browser, its report, and our published scores.
- **Writing**: page rows through the upload endpoint with `packages/access`'s `authorize`; database tables with server-side value checks, two-way relations and type conversion (M3); page bodies as Yjs documents behind the sync service's update gate; demo seeding that writes new pages' rows and bodies straight to Postgres after the gate's whole-document check (`apps/sync/src/seed`, `apps/server/src/admin/demo-databases.ts`).
- **File storage**: built in PR 1 ([decision 0060](../decisions/0060-attachments.md)). Before it, the editor's `image` and `file` blocks had an `attachmentId` but nothing stored or served attachments. Uploads belonged to M1b in [the week-2 re-plan](replan-week-2.md); M4 needed them first, so PR 1 built them and M1b keeps link previews, favorites, search, templates and the PWA.

## Scope

In M4:

- **An import screen** in the app: drop or pick a ZIP, a folder or files; choose where the pages go (under a page, at the top level, or in your Private section); see the preview report; confirm each CSV's column types; start; watch progress; read the result with links to what was made.
- **Import jobs on the server** that read the export, write pages, databases, rows and attachments with the importer's own permissions, rewrite links between imported pages once they all exist, survive a restart, and can be cancelled.
- **Attachments**: storing, serving and quota-counting files, used by imported images and files and, since it's the same code, by uploading an image or file in the editor.
- **Re-imports** idempotent on file path plus content hash.
- **Folders of Markdown with shared front matter** imported as a database whose rows are those pages (question 4).
- **CSV values the readers keep as text today**: grouped numbers, currency, slash and dot dates, and null tokens, now offered as types in the confirmation step, with the user choosing the reading (for example day/month or month/day).
- **Fidelity**: golden files for every MVP block and property type in each format, and the low constructs raised (footnotes, tables, local images, HTML images, links and tables).

Not in M4: our own Markdown and YAML round-trip format (it needs the exporter; question 6); DOCX and OPML (after the beta, per the proposal); rebuilding formulas and relations from CSV values (onboarding help, as the proposal says); importing comments or page history; any connector to another product.

## Design

### Where the export is read

On the server, in an import job (question 1). The browser uploads the files; the server reads them with the Node importer, at its full limits (5,000 files, 500 MB) and with worker memory caps, which a browser can't enforce. The upload is chunked and resumable, so a large export survives a dropped connection, and the job keeps going if the tab closes.

The raw upload is temporary: it's deleted when the job ends, or after 7 days if nobody finishes it. Only the imported content and, per file, its path and hashes are kept. This matches the proposal's onboarding promise (delete partners' files after the import). The import check stays browser-only, and its page says so; the import screen says plainly that the files are uploaded.

### Jobs

`app.import_job`: workspace, the member who started it, the destination (a parent page id, or the top level, or Private), a **source key** naming the export for re-imports (question 3), state, progress counters and the confirmed column types. States: `uploading`, `reading`, `ready` (preview waiting for confirmation), `writing`, `done`, `failed`, `cancelled`. (Built in PR 2 without `linking`: see below.)

- **Upload**: `POST /api/imports` makes a job; `PUT /api/imports/:id/files` takes chunks (each a file path and byte range, at most 8 MB), recorded so a retry resumes; `POST /api/imports/:id/read` starts reading. Uploads count against the workspace's storage as they arrive, and the job is refused past the quota.
- **Reading** runs the importer (`@workspace/import/node`) over the stored files and keeps the bundle and report with the job. Reading is the same code the check runs, so the preview matches what the check showed for the same files.
- **Confirming**: `GET /api/imports/:id` returns the report and each database's columns with their candidates; `POST /api/imports/:id/start` carries the user's column types and readings. The server re-checks each confirmed type against every value and refuses one that doesn't fit, rather than writing nulls.
- **Writing** in batches of about 500 rows, each batch one transaction, through the same `authorize`/`applyChange` checks as uploads, with the importer as the actor and access re-checked per batch, so removing the importer or the destination stops the job at the next batch. Progress is the job's counters; the screen polls them.
- **Linking**: once every page exists, links between imported pages become page links, and those whose target wasn't imported become visible placeholders, as the proposal says. Bodies were written with placeholders resolved where possible already; this pass catches targets made later in the same job. *As built (PR 2, [decision 0061](../decisions/0061-import-jobs.md)):* every id is derived from the job and the importer's id before anything is written, so links are written final in the first pass and no linking pass exists; a link to something the job won't write becomes text saying so.
- **After**: PowerSync compaction runs once the job ends (M3's lesson: bulk row writes share the workspace's bucket), the raw files are deleted, and the result report (the readers' report plus what the writer did) is kept with the job for 30 days.
- **Restarts**: a job in `writing` resumes from its last committed batch when the server starts; every write is idempotent (below), so a batch committed just before a crash isn't written twice.
- **One job per workspace at a time**, so access changes and re-imports serialize simply.

### What gets written

- **Pages**: one page per Markdown or HTML file and per folder, parents first, in the readers' order, under the destination. A new page's row and body are written in one transaction, the body straight to `page_bodies` after the update gate's whole-document check, as seeding does; nothing else holds a brand-new page.
- **Databases**: one per CSV (and per Markdown folder imported as a database): the database page, its properties from the confirmed columns, a table view, and a row per line, values checked by the same server code that checks cell edits. The first text column becomes the title unless the user picks another. A CSV past M3's cap of 50,000 rows is refused in the preview, with the reason.
- **Front matter** on a page that isn't imported as a database row is kept as a two-column table at the top of the page, reported as approximate, so nothing is dropped.
- **Attachments**: each local image or file referenced from an imported page is stored and its block points at it; one the export doesn't contain becomes a placeholder naming the missing path.

### Attachments

- **Storage** behind a small interface (`put`, `get`, `delete`, by content hash): a disk directory on a Docker volume for staging and Coolify now; an S3-compatible store is a later adapter, not M4. Files are deduplicated per workspace by SHA-256.
- **`app.attachment`**: id, workspace, content hash, size, media type, name, the page it was first used on, and a reference count from page bodies. Counted toward the workspace's storage.
- **Serving**: `GET /api/attachments/:id` checks access through a page that uses it, on every request (so revocation applies), and sends `Content-Disposition`, `X-Content-Type-Options: nosniff` and a sandboxing CSP. SVG and HTML are always sent as downloads, never inline. Images get a size cap and are served to `<img>` only from our own origin, so the site's `img-src 'self'` stays as it is.
- **Offline**: attachments on pages a device has opened are cached by the service worker, within a size budget; past it they show as "available online".
- **In the editor**: pasting, dropping or picking an image or file uploads it and inserts the block. Upload uses the same endpoint the import job uses internally.

### Re-imports

Each written item records its source in `app.import_item`: workspace, source key, normalized path, the page or database made, `sourceHash`, `outputHash`, and the body's hash as written.

- **Unchanged** (same path and `sourceHash`): skipped.
- **New path**: written as on a first import.
- **Changed source, page not edited since** (its current body hash equals the one written): the body is replaced through the sync service, so anyone with the page open sees it and the gate checks it, and the row's title and properties are updated. A service connection with a token scoped to that page (`packages/tokens`) does this; it's the one new path into the sync service.
- **Changed source, page edited in the workspace since**: left alone and listed in the report as "changed in both places", with the option to import that file again as a new page beside it (question 3).
- **Path gone from the export**: the page stays, and the report lists it.
- **CSV rows**: a database is re-imported by row position plus the title column's value: rows whose values didn't change are skipped, changed rows are updated cell by cell (M3's per-property merge, so a cell edited in the workspace since wins and is reported), new rows are added, and missing rows are left and reported.

Block ids stay those of the readers (deterministic per path and tree position), so an unchanged file gives an identical body.

As built in PR 4 ([decision 0063](../decisions/0063-reimports.md)): an export is matched by its name; each database's columns and each row's written cells are recorded too (`import_item.columns`, `import_row`); a column deleted or retyped in the workspace is left out; and a page edited since keeps its record, so the next re-import offers it again.

### Permissions

- **Who can import**: any member, into places they can create pages (question 5); guests can't. Owners and admins see every job in the workspace and can cancel one.
- The job acts as its member: it can only write where they can, and their removal or a lost share on the destination stops it at the next batch, with what was written kept and reported.
- Imports into a Private section stay private: everything made is the importer's Private page, synced only to them.
- Attachments inherit the access of the pages that use them; one used only by pages a person can't see isn't served to them.

### Fidelity work

Driven by today's report, not by guesswork; each item a golden file first:

- **Markdown**: footnotes (0.50) become a numbered "Notes" section with links back, local images (0.63) become attachments, links (0.68) between files resolve through the linking pass, tables (0.75) keep column alignment, raw HTML inside Markdown (0.50) goes through the HTML reader instead of staying as text.
- **HTML**: `<img>` (0.00) becomes an image block (attachment or safe URL), links and tables reach Markdown's level, and `<mark>`, captions and `<h4>`–`<h6>` get a defined mapping. Scripts, styles, iframes and SVG stay dropped and reported: that's the design, not a gap.
- **Golden files** for every MVP block (paragraph, headings, lists, to-dos, toggles, quotes, code, callouts, dividers, images and files, tables, page links, mentions, link cards) and every MVP property type, in each format where the format can express it; where it can't, a test says so.
- The ratchet stays: no construct's score may drop, and the published scores on the check page are regenerated with each change.

### Performance

Targets, measured on staging-sized hardware in PR 5: an export of **1,000 pages, 200 images and a 10,000-row CSV** imports in **under 2 minutes** end to end, and the workspace stays usable meanwhile (another member's typing and syncing aren't slowed past M2's targets). A first-sync after the import stays within M3's measured timings for the same row count.

## Pull requests

Larger PRs, as agreed (2026-12-10); each leaves the app working and tested, with positive, negative and edge-case suites and the coverage thresholds.

1. **Attachments** (done: [decision 0060](../decisions/0060-attachments.md); M1b's uploads, built here). Storage interface and disk adapter, `app.attachment`, upload and serving routes with their access checks and headers, quota counting, image and file upload in the editor, offline caching, the deployments' volume, and a decision record. Ships on its own: users can add images and files to pages.
2. **Import jobs on the server.** Migrations for `import_job` and `import_item`, the upload, read, confirm and start routes, reading with the Node importer, writing pages, databases, rows and attachments in batches with per-batch access checks, the linking pass, resuming after a restart, cancel, compaction after, deleting raw files, and first imports only (re-imports refused until PR 4). Tests include a crash between batches, removing the importer mid-job, an export at each limit and one past it, and a property test that a job's result is the same however it's interrupted. *Built:* as planned, without the linking pass (ids are allocated up front), with column choices limited to the inferred type or text until PR 3's screen adds the other readings; limits are the importer's, tested in `packages/import`.
3. **The import screen.** Drop and pick (reusing the check page's drop code), destination picker, the preview report (reusing the check page's report), column confirmation with the new readings (grouped numbers, currency, slash and dot dates, null tokens), progress, cancel, the result report with links. End-to-end tests in Chromium and WebKit, including a large export and a closed tab mid-import. *Built:* as planned, at `/import` for members ([decision 0062](../decisions/0062-import-screen.md)). The server offers only the readings that fit every cell of a column, with sample cells shown as each reading makes them, and the planner reads each cell again with the reading chosen. The report is computed on the server from the same bundle. The result links what was made under the destination. Coming back shows the open import, or the member's latest until they put it away. A 1,000-page export with a 5,000-row table imports in 15–24 s on a developer machine.
4. **Re-imports and folders as databases.** `import_item` matching, unchanged, new, changed and edited-in-both cases, page body replacement through the sync service with a scoped token, CSV rows by position and title, Markdown folders with shared front matter as databases. A property test that importing an export twice gives the same workspace as importing it once, and that a re-import never overwrites an edit. *Built:* as planned ([decision 0063](../decisions/0063-reimports.md)). Rows are matched by position and title, then title alone; columns and the folder-or-pages choice made before stay as they were; a page edited since can be imported beside it; the server reaches the page service at `SYNC_URL`.
5. **Fidelity and acceptance.** The fidelity work above, golden files for every block and property type, the timings, the demo script, the acceptance list, and the security page updated for uploads and attachments. *Built:* ([decision 0064](../decisions/0064-fidelity-and-acceptance.md), [acceptance list](m4-acceptance.md), [demo](../demos/m4-import.md)). Table alignment joins our format; footnotes become numbered notes; HTML inside Markdown is read by the HTML reader; GitHub alerts are callouts; web images are image blocks by address; front-matter lists are multi-selects. Markdown 0.853 → 0.862 and HTML 0.723 → 0.745 over more golden files, with no construct lower. Link cards, notes linking back and data-URL images are left out. The plan's size imports in about 26 s on a developer machine, typing unaffected and one sync operation per row; a new device's first sync of the imported 10,000-row database takes about 1.8 s against 1.2 s for the same rows written otherwise, which is a follow-up. Staging-sized hardware is timed by hand in the demo.

## Risks

- **Storage on one server.** Attachments on a Docker volume live and die with that VM. Backups of the volume are part of PR 1's deployment notes; an S3-compatible adapter is the fix when a second server or real backups are needed (M7's backup drill).
- **Untrusted files served from our origin.** An uploaded HTML or SVG file served inline could run script as us. PR 1 sends every non-image type as a download, checks image types by content rather than name, and tests each with a hostile file.
- **Large jobs and the sync bucket.** 10,000 rows written at once is 10,000 operations every member's device downloads. Compaction after the job, and the first-sync measurement in PR 5, check it; if it's slow, writing databases in Private first and sharing them after is the fallback.
- **Re-import rules are subtle.** "Edited since" compares body hashes, which only works because the writer's output is deterministic; the property test in PR 4 holds both to it.
- **Five pull requests.** If M4 runs long, folders as databases (question 4) and the editor's own uploads go last; import, attachments for imports and re-imports stay.

## Questions for the product owner

Answered 2026-12-10: the recommendation, in all six.

1. **Where the export is read.** Recommended: on the server, in a job, with the upload deleted when the job ends; full limits, attachments included, and the job survives a closed tab. Alternative: read in the browser like the check, uploading only the result and the attachments. That keeps raw text off our servers, but caps imports at the browser's 200 MB without attachments' bytes counted, and the server must re-check everything a browser sends anyway.
2. **Attachment storage in M4.** Recommended: yes, on a disk volume behind an interface, which also gives the editor image and file upload. Alternative: no storage yet; local images in exports become placeholders naming the file, and partners re-add them by hand (most exports have images, so this is a poor first move).
3. **Re-import of a page edited since.** Recommended: leave it and report "changed in both places", offering to import that file as a new page beside it. Alternatives: the export always wins (simple, loses edits); or the page always wins silently. The source key (which earlier import a new one matches) is the destination plus the top folder name, changeable in the screen.
4. **Markdown folders with front matter.** Recommended: when every Markdown file in a folder has front matter with mostly the same keys, the preview offers to import the folder as a database (rows are the pages, keys are properties, types confirmed like a CSV's); otherwise front matter becomes a table at the top of each page. Alternative: always a table, no databases from Markdown.
5. **Who can import, and limits.** Recommended: any member, into places they can create pages, one job per workspace at a time; the readers' limits (5,000 files, 500 MB per import), 25 MB per attachment, everything counted toward the workspace's storage. Alternative: owners and admins only.
6. **Our own round-trip format.** Recommended: not in M4. It needs the exporter (`packages/export`), which isn't built, and it's only useful once there's something of ours to re-import. Alternative: build the exporter and the round-trip import as a sixth PR here.
