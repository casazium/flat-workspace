# Plan: the whole-workspace export

Status: **approved 2026-12-21 with the recommended answers** (questions at the end). It was revised before approval after two independent reviews: one checked the design against the code, the other covered privacy and security.

## Goal

An owner can take the whole workspace out as ordinary files, read it with any Markdown editor or spreadsheet, and bring it back into a workspace with nothing lost. This is the "open formats out" half of the pitch, and partners will ask how they would leave before they move in ([M7's question 8](m7-beta.md#questions)).

**Acceptance (from the proposal):**

- "Each page becomes a Markdown file with YAML front matter, folders mirror the tree, and each database becomes a folder of row files plus a schema file. Importing that layout must reproduce the workspace."
- "Our Markdown and YAML export" carries "everything, including formulas, relations and views", and loses nothing on the way back.
- The fidelity score gains the round-trip format, weighted 1 for blocks, 5 for database columns and views, and 10 for relations and formulas. CI fails if any construct's score drops below 100%.

Partners already use staging, so also: nothing that works today gets worse. **An export never holds anything its exporter couldn't open in the app, and an import never writes as anyone but the member importing.**

## What already exists

- **`packages/export` writes one page as Markdown** (`writeMarkdown`, [decision 0080](../decisions/0080-agent-markdown.md)). It is CommonMark with GitHub's tables, task lists and alerts, plus the agent dialect: `fw-mention:`, `fw-page:`, `fw-card:`, `fw-file:`, toggle and callout quotes, `<u>`. It names ten known losses (`LOSSES`). It takes a `Names` resolver for the titles of mentioned pages and people. Block ids are given beside the Markdown, not in it. Its only user is the agent tools.
- **`packages/import` reads Markdown, HTML and CSV** into `ImportBundle` (`types.ts`). It turns a folder of pages that share front matter into a database (`folders.ts`). A folder's own page is its `index.md`, `readme.md` or `index.html` (`INDEX_NAMES`, `importer.ts:16`). Nothing reads our own round-trip format yet.
- **Import limits** (`LIMITS`, `limits.ts`):
  - 5,000 files and 500 MB an import, a cap `admit` applies whatever the caller passes;
  - 1 MB a Markdown file (larger files are dropped before they are read);
  - 50 MB a CSV.

  `.json` and `.yaml` files are taken as attachments. A live page may be up to 32 MiB ([decision 0114](../decisions/0114-page-size-and-write-rate.md)).
- **Import jobs** ([decision 0061](../decisions/0061-import-jobs.md)) run on the server with a Postgres lease (`app.import_job`, `ImportRunner`). They survive restarts and can be cancelled.
  - Plans are deterministic per job (`plan.ts`).
  - Every write goes through `applyUpload` as the member importing (`imports/write.ts`). The server sets `author_id`, `created_by`, `created_at` and `resolved_by` itself (`upload/comments.ts:32`).
  - Destinations are a page, the top level, or the importer's Private section (`routes.ts:75`).
  - Templates already produce property, formula, view, row and edge operations for a copy (`apps/server/src/templates/copy.ts`). That is the import's model for writing databases.
- **What a workspace holds:**
  - **Pages:** `app.page` holds the tree (`parent_id`, `sort_key`), `title`, `icon`, `kind` (page, database or row), `scope` (workspace or Private, with `owner_id`) and `trashed_at`. There are no covers.
  - **Bodies:** Yjs documents in `page_bodies`.
    - The page service writes each update to `page_update` as it arrives (`apps/sync/src/server.ts:563`).
    - `storedBody` (`imports/earlier.ts:94`) reads the snapshot plus its updates on any Postgres client, so a body can be read inside a transaction.
    - `decodeDoc` and `yDocToDoc` (`packages/editor/src/yjs.ts`) turn it into our document.
    - Blocks carry ids, and bodies refer to attachments, pages, people and dates by id.
  - **Databases:**
    - `database_property`: a `Property` of each type, with `version`, `position` and a soft `deletedAt`, which exists so that formula references keep their meaning.
    - `formula_definition`: a stored form that names properties by id, with `language_version` and `disabled`.
    - `database_view`: filters whose `value` may hold person or row ids, plus sorts, grouping, hidden properties and column widths.
    - Rows: pages of kind `row`, with `row_values.cells` and `unconverted`.
    - `relation_edge`: a relation's backlink edges are mirrors the server writes itself, under `mirrorId(id)`.
    - The title property's id is derived from the database id (`titlePropertyId`, `packages/schema/src/title.ts`).
    - Formula and rollup values are computed on the device, with `UTC_ZONE` and a clock (`apps/web/src/database/computed.ts`).
  - **Comments:** `comment_thread` is anchored to a block id by Yjs relative positions, with a quote of up to 500 characters. `comment` holds flat replies. Rebuilding an anchor from the quote (`findQuote`) lives on the editor side, and fails when the quote repeats in its block.
  - **Attachments:** `app.attachment`, readable by whoever can read its own `page_id` (`attachments.ts:141`). The bytes are on disk under the attachments directory, which restic backs up every 15 minutes except `tmp` and `imports`, and keeps for 35 days. Each file has a malware verdict in `file_scan`. Unused files are swept (`attachment_unused`).
  - **People:** `profile` holds names only, and emails are never in what members sync. Removed members keep a `workspace_member` row with `removed_at`. `legacy_member` holds M1's members only.
- **Mentions notify people** once a page is quiet (`apps/sync/src/mentions.ts`), and so do new comments (`notifyOfComment`).
- **Formulas print two ways:** `print` keeps ids (`[#p_…]`). `displayText(toDisplay(…))` gives names (`packages/formula/src/forms.ts`). `rewriteRefs` maps property ids.
- **The latest migration is 0046 and the latest decision 0115.**

## Scope

**In this plan:**

- the export format, its writer and its reader, in their own packages with no UI imports
- importing the format exactly, through the existing import jobs
- an export job on the server, its download, and "Export workspace" in the workspace's settings
- `admin export --as <person>` for the operator
- the format's fidelity score, its golden workspace and a round-trip property test

**Not in this plan:**

- page history (question 4) and the trash (question 5)
- a scheduled or automatic export, and exporting to cloud storage
- HTML, PDF or DOCX export
- exporting one page or one database from its menu. The writer makes that a small follow-up, but it is a separate permission question.
- re-import matching for this format. Each import makes new pages; matching can come later, keyed on the source workspace.

## Design

### What goes in: the exporter's view, and nothing else

The export is built from what the exporter can open in the app, decided by the same `pageAccess` the server uses for everything else, not from what's in the tables.

- **Pages:** workspace pages the exporter can read, and the exporter's own Private pages. Other people's Private pages are never included, not even for owners (question 2).
- **Relations:** an edge is kept only if the rows at both ends are in the export. The export never assumes that an edge's far row is one the exporter can open; it checks. A relation to a database outside the export, any rollup through or onto one, and any part of a view that names them or a row outside the export, are left out of the schema file and `_exact` alike, so nothing names what the exporter can't open.
- **Formula and rollup values** are computed over the exported rows only, as a device computes them.
- **Names:** links and mentions resolve titles through the same view. A link or mention of a page outside the export, and a file outside it, is written as text with no title or id, in the Markdown and in `_exact`. A link to a row with no file of its own goes to its database's CSV. A link to a trashed page is kept as its text, and the report says so.
- **Files:** a file is included only if `readAttachment` would serve it to the exporter. That follows the file's own page, not the page that shows it, so an image pasted from a Private page stays out. A file that failed the malware scan, or hasn't been scanned, is left out, and its block becomes a placeholder.
- **Tables:** the snapshot reads an **allowlist** of tables and columns, never "everything but the secrets". A test fails when a migration adds a table or column that the export neither lists nor marks as left out.
- **No counts of what's hidden:** `workspace.yaml` lists the kinds left out (secrets, sharing, personal data, history, the trash), but never counts other people's Private pages or anything else the exporter can't see today.

### The layout

An export is a ZIP named for the workspace and the date. Unzipped, it is a folder anyone can open:

```text
Acme/
  workspace.yaml                 format and version, workspace name, when, by whom, the clock and time zone used, people, and what was left out
  Plans/
    index.md                     a page with pages under it: a folder, its own text in index.md
    Q1.md                        a page with none: a file
  Tasks/                         a database: a folder
    Tasks.csv                    every row: id, title and one column per property, as text
    Tasks.schema.yaml            properties, select options, relations, formulas and views
    Fix the login.md             a row that has a body (its child pages, if any, in a folder beside it)
  _files/
    3f/3fa9…e1/diagram.png       attachments, one folder per file's hash, under its own name
  _exact/
    pages-0001.jsonl             exact page documents, one page per line, in files of at most 64 MB
    databases-0001.jsonl         exact properties, cells, edges, views and order, one database per line
    comments-0001.jsonl          threads and replies, one page per line
    files-0001.jsonl             each attachment's record and where its bytes are
    hashes-0001.jsonl            each Markdown, CSV and schema file's SHA-256 at export
```

- **Markdown, CSV and YAML are for people; `_exact` is for the way back.** Someone leaving reads the first three. Our importer reads `_exact`. All of them come from one snapshot.
- **Folders mirror the tree.** A page with child pages is a folder with an `index.md`, as the importer already reads. Siblings keep their order through `order:` in the front matter, because file systems sort by name.
- **File names come from titles:**
  - Characters that aren't safe on Windows, macOS or Linux are replaced, and Windows' reserved names (`CON`, `NUL` and the rest) get a suffix.
  - Names are cut to 60 bytes at a character boundary.
  - Siblings are deduplicated after NFC normalisation and case folding, as `Name (2).md`.
  - A leaf page titled like one of `INDEX_NAMES` becomes `index (page).md` (its own case kept), so no importer takes it for its folder's page.
  - An empty title becomes `Untitled`.
  - Names never collide with `workspace.yaml`, `_files`, `_exact` or `_deep`, however they're cased.
  - A path that would pass 1,024 characters or 64 segments continues under `_deep/`, in a folder named with the page's id so it can't collide.
- **Front matter** on each page holds `id`, `title`, `icon`, `order`, `created` and `updated`, plus `private: true` for a Private page. A title or icon that YAML would read as syntax is quoted by the `yaml` library, never written by hand.
- **Read by any other tool**, including our own generic importer if `_exact` is deleted, the layout gives pages, folders, links and images. Each database's CSV becomes a database named after it. PR 1 tests what our generic importer makes of the layout without `_exact`, and records the fidelity it expects.

### Page text

- **The writer** is `writeMarkdown` with an **export dialect**. Links to pages and files are relative paths (`[Q1](../Plans/Q1.md)`, `![diagram](../_files/3f/3fa9…e1/diagram.png)`), so they work in a Markdown editor, on GitHub and in a file browser. Mentions of people and dates, cards, toggles, callouts and underline are written as the agent dialect writes them.
- **`_exact`** holds each page's document as JSON of **our schema** (`packages/editor`'s nodes, never an editor library's output), with every block id. A comment's anchor is resolved at export from its Yjs relative positions to character offsets within its block, using `y-prosemirror` on the server.
- **Edits are noticed, never silently dropped.** `_exact/hashes-*.jsonl` holds each Markdown, CSV and schema file's SHA-256 at export.
  - **A Markdown page that was edited** is read from its Markdown, with the losses `LOSSES` names reported. Block ids are kept wherever a block is unchanged.
  - **An edited CSV or schema file** isn't read. The database comes from `_exact`, and the report names the file whose edits weren't taken.
  - **Hashes only detect edits; they are not a seal.** Anyone can recompute them, so the importer trusts nothing in the archive (see "Importing it back").

### Databases

- **`<Name>.schema.yaml`** lists each property with its id, name, type, settings and format:
  - a select's options (id, name, color);
  - a relation's target database, by id and path;
  - a rollup's relation, target property and aggregate;
  - a formula's readable source with property names (`displayText(toDisplay(…))`), and its stored form;
  - then the views, with their filters, sorts, grouping and hidden properties.
- **`<Name>.csv`** is RFC 4180 with a header row, in UTF-8 with a byte-order mark so spreadsheets open it correctly.
  - Each cell is written as a person would type it: an option's name, names joined by commas, ISO dates, `true` and `false`, a person's name, related rows' titles. Numbers are written as stored, whatever their format (`0.25`, not `25%`), so no locale is assumed.
  - **Formula and rollup columns hold their values**, computed at export by `packages/formula` with the clock and time zone recorded in `workspace.yaml` (UTC, as the app uses), and marked computed in the schema.
  - A text cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'` in the CSV only, so a spreadsheet never runs it. Numbers, negative ones included, are written as they are.
- **`_exact`** holds everything needed to rebuild the database exactly:
  - the properties with `version`, `position`, number format, `deletedAt` and the formula's `language_version` and `disabled`;
  - the cells as stored, with option ids, person ids and `unconverted` values;
  - edges by row id, written once per relation and not as their mirrors;
  - each row's order;
  - the views.

  Soft-deleted properties are kept in `_exact`, so formulas that name them still mean the same thing, but they're left out of the CSV.

### Comments and people

- **`_exact` holds each thread:** its block id, its offsets within the block, its quote and whether it's resolved, plus each reply in our comment schema with its author's name and time.
- **`workspace.yaml` lists the people the export mentions,** by id and name only, never by email (question 7). The writer keeps only people its pages, cells and comments name, and the exporter.
- **Coming back, everything is written by the member importing,** through `applyUpload` as today. A file can't make a comment, a page or a cell look as if someone else wrote it.
  - A comment keeps its original author and time as a line of text at its start ("Ada Lovelace, 3 Dec 2026:"), which reads as what it is (question 3).
  - A mention or person cell keeps its person only if that id is a member of the destination workspace. A mention someone writes by hand can already name any member, so this grants nothing new. Any other person becomes their name as text.
  - Nothing is added to `legacy_member` or to the workspace's members.
- **An import of this format notifies nobody:** no in-app items, email or Slack for mentions or comments, as with mentions an AI writes ([security.md](../security.md)). Tests prove it for both paths.

### What the export leaves out

- **Secrets and access:** sessions, accounts, sign-in codes and requests, API tokens, OAuth clients and grants, Slack's installation, AI keys and settings, invites and redemptions, share links and their tokens, Stripe ids, terms acceptances.
- **Sharing:** page shares, guests, and the guest copies of pages and comments. They name people who may not exist where the export goes, so the importer couldn't keep them.
- **Personal or derived data:** favorites, notifications and notification settings, search copies (`page_text` and `page_words`), authorship (`page_author`), write ledgers, AI usage, agent actions, and import records.
- **History and the trash** (questions 4 and 5).

### Making the export

- **Who:** owners and admins export the workspace as they see it. A member can export only their own Private pages, and guests can't export (question 1). The server checks the role when the export is asked for, when the job starts, and at download.
- **The job:** an export job (`app.export_job`, migration 0047) follows `ImportRunner`. It holds a Postgres lease, is restart-safe and cancellable, and reports progress.
  - It reads the snapshot in one repeatable-read transaction: pages, bodies (through `storedBody` on that transaction, so bodies match the rows exactly), databases, comments and the attachment list. It spools them to a work directory and then commits, so no transaction stays open while files are copied.
  - The page service isn't involved, so live editing isn't slowed.
  - The files it will copy are pinned until the job ends, so the unused-file sweep skips them.
- **Writing the archive:**
  - The writer handles one page or database at a time from the spooled data, so memory stays flat as the workspace grows. Formula values are computed per database, over that database and the databases its relations reach.
  - The ZIP is streamed to disk. Attachments are stored as they are, not compressed again. The archive uses ZIP64 when an entry or the whole archive passes 4 GB. PR 3 checks whether `fflate`'s streaming writer does this; if not, we write the records ourselves, as the test writer in `packages/import/src/archive` already does.
- **Where it lives:** its own `exports` directory, which backups exclude and the file sweep ignores.
  - A ready export is deleted 24 hours after it is ready, or when the same person's next export is ready.
  - It is deleted sooner when its requester is removed or demoted, or deletes their account, or when the workspace is deleted.
  - Until then it holds the workspace as it was. security.md says so: a page moved into Private or deleted after the export stays in that file until it's deleted.
- **Limits:**
  - each person has 3 exports a day and one running at a time;
  - at most two export jobs run on the server at once;
  - a job starts only if free disk is at least twice the estimated size plus 1 GB.

  Exports don't count toward storage, because they're short-lived and capped.
- **The download:** `GET /api/exports/:id/download`, for the person who asked only.
  - Export ids are random (`x_` plus 22 characters) and checked for shape, and "not yours" answers the same 404 as "missing".
  - The response is `application/zip`, with `Content-Disposition: attachment` built by the existing `disposition()`, `Cache-Control: no-store` and `nosniff`.
  - The POST that starts an export goes through the existing origin checks and a rate limit.
  - In the app, settings shows "Export workspace", the job's progress, and the download when it's ready.
- **`admin export --as <person> <workspace> <path>`** builds the export as that person would get it, under the same rules. It writes the file with mode 0600 and logs who ran it. The operator's guide says to hand someone's Private pages to nobody but that person.

### Importing it back

- **Recognising it:** `packages/import` (in `src/ours`) recognises the format from `workspace.yaml`'s `format: flat-workspace-export` and its version, before the generic `admit`, and reads it on its own path with its own limits (question 6). It reads `_exact`, compares each file with its recorded hash, and builds the intermediate form, extended with what only our format has: page and block ids, views, relations, formulas, rollups and comments.
- **Trusting nothing in the archive:**
  - Every document is validated with `packages/editor`'s rules, the same ones live uploads meet, and every comment with the comment schema.
  - Every formula's stored form is parsed, checked, and printed again.
  - Any page, property, row, person or file id that isn't in the archive's own id map is dropped, and the report says so. An archive can't point at anything already in the destination.
  - Files are hashed by the importer; a hash in a path means nothing. An existing destination file is never reused on a claimed hash (as `write.ts` already does).
  - JSON lines and YAML are parsed with limits on size and nesting, and YAML with the existing limits on aliases.
  - Page bodies are held to the page size cap.
- **Ids:** everything gets new ids, derived from the job id so the job's plan stays deterministic. One map of old ids to new ones rewrites every reference: page links and mentions, relations, rollups, formulas (`rewriteRefs`), view property ids, and the person or row ids in view filters, by the filtered property's type.
  - **Derived ids are derived again, not mapped:** each database's title property is `titlePropertyId(new database id)`, everywhere it's named.
  - Relations are written once, and the server writes their mirrors, as for any relation.
  - Block ids and select option ids are scoped to their page or property, so they stay the same.
  - Comment anchors are encoded again against the new document from their offsets.
- **Writing:** the import writes database operations the way template copies do (`templates/copy.ts`), and comments through the comment path, all as the importer, with notifications off.
- **Destination:** a page, the top level or the importer's Private section, as for any import. **Pages marked `private: true` always go into the importer's Private section**, whatever the destination, so a Private page never lands where the whole workspace can see it. The import screen shows "Export from this product" with counts.
- **As built** ([decision 0119](../decisions/0119-importing-a-workspace-export.md)):
  - Comments start with a line naming their author and when, in UTC.
  - A thread on a page as a whole goes on its first block, since our threads are always on a block.
  - Threads and comments get ids in the order they were written, as one transaction gives them all one time.
  - A property the export had deleted is made, then deleted last. A formula an admin had turned off stays off.
  - A relation that would link Private and workspace pages is left out (decision 0117).

### Fidelity

- **A new format, `ours`**, in `packages/import/src/fidelity`, weighted as the proposal says: 1 per block construct, 5 per column type and view, and 10 per relation, rollup and formula (a new weight). It is scored by comparing two exports construct by construct, not from the importer's own report.
- **The golden workspace** is built by a script in `fixtures/open-formats`, written in-house. It has:
  - every block type and mark, and nesting;
  - every property type, relations both ways, and formulas and rollups across databases, `NOW()` among them;
  - both view kinds, with filters on people and rows;
  - comments resolved and open, including quotes that repeat in their block;
  - attachments and Private pages;
  - deep trees, titles that collide, hold Unicode or YAML syntax, or are named `index` or `CON`;
  - empty pages and databases, and soft-deleted properties.
- **The round trip must be exact:** export the golden workspace, import it into an empty one, and export that. The two `_exact`s must be equal apart from ids, which must map one to one, and comment anchors must have the same offsets. CI fails otherwise. Golden tests use a fixed clock.
- **A property test** generates workspaces and checks the same equality, at 200 a run: trees, bodies from `agent.test.ts`'s generator, and databases with random properties, cells, relations and formulas.

## Pull requests

Three PRs, each buildable and tested, in the order the round trip needs.

1. **The format.**
   - `packages/export`: the writer, over a source that yields one page or database at a time. It covers the export dialect, file names, front matter, CSV with computed values, schema files and `_exact`.
   - `packages/import`: the reader on its own path, with its limits, validation, the id map and derived ids.
   - The golden workspace, and the round trip through the intermediate form: write, read, write again, equal. Plus the property test, and the generic importer's result without `_exact`.
   - Decision records: the format; computing values at export; the new dependencies of `packages/export` (`yaml`, `fflate` and `@workspace/formula`, whose licenses are already allowed).
2. **Importing it.**
   - The import job writes what only our format has: database operations as template copies write them, comments as text-attributed replies with their anchors, and Private pages into the importer's Private section.
   - Notifications off for this format, the import screen's summary, and the `ours` fidelity score.
   - The round trip through Postgres: build the golden workspace in a test database, export it with PR 1's writer reading from Postgres directly, import it, export again, and compare.
   - security.md: import rows for this format.
3. **Exporting on the server.**
   - Migration 0047 (`export_job`), the job and runner, the snapshot under `pageAccess` with the table allowlist, and pinned files.
   - The streaming ZIP, the `exports` directory (excluded from backups), the download route, the sweep and the deletions, and the limits.
   - `admin export --as`, and "Export workspace" in settings.
   - End to end in Playwright: build a workspace, export it, download it, import it into a new workspace, and compare.
   - security.md rows, a decision record for the job and download, an acceptance list held to its tests, and a demo script.

## Testing

- Every test file has positive, negative and edge-case suites. Coverage stays at 90% of lines, statements and functions and 85% of branches. Each new check and limit is mutation-checked.
- **Leak tests inflate every entry before scanning it**, with a control string seeded where it must be found, so a scan that can't see inside the archive fails instead of passing. They cover:
  - other people's Private pages, their titles and text;
  - rows the exporter can't open, reached through a relation edge seeded in the test, including their titles in the CSV and in rollup values;
  - a Private page's file shown on a workspace page;
  - the titles of mentioned pages the exporter can't open;
  - a seeded session token, invite secret, link token, API token and AI key.
- **Writer:**
  - each construct, and each of `LOSSES`, made exact;
  - file names: unsafe characters, reserved names, case and NFC collisions, cuts inside a multi-byte character, paths too long or too deep, and titles of `index` and `README`;
  - CSV escaping, negative numbers included;
  - formula values: errors, blanks, cycles and a fixed clock.
- **Reader:**
  - edited Markdown, CSV or schema files, against untouched ones;
  - a version it doesn't know, and `_exact` missing, malformed, huge or deeply nested;
  - ids that point outside the archive, documents outside our schema, bad formula forms;
  - file bytes that don't match their path's hash;
  - limits.
- **Import:** the comments, pages and cells it writes are all by the importer, even for an archive that names destination members as authors. Nobody is notified. Private pages land in the importer's Private section.
- **Server:**
  - each role;
  - a person removed or demoted before the job starts, mid-job, and before download;
  - a restart mid-job, a cancel, two jobs at once, the server-wide cap, and the disk check;
  - the sweep and each deletion;
  - another person's export id, and a quarantined file;
  - the table allowlist test failing on an unlisted table.
- **Timings, by hand on staging-sized hardware** as with M4's: 1,000 pages, 200 images and 10,000 rows (2,000 of them with bodies) export in under 2 minutes and import back in under 4. That export holds about 3,300 files. Memory stays flat as the workspace grows.

## What's needed from you

Answers to the questions below. Nothing outside the code is needed: no new service, account or money.

## Risks

- **A large workspace passes the import limits.** Exporting always works. Importing back may not until the format's limits grow. A refusal comes before anything is written, and names the reason.
- **Formula values in the CSV could differ from the app's** if the evaluator ever behaves differently in Node and the browser. Both run the same package with the same zone. The golden workspace checks the CSV's values, and `_exact` never depends on them.
- **Someone edits the files, then imports.** Edited pages are read from their Markdown, with the known losses reported. Edited CSV or schema files are reported and not taken. That's the honest outcome, and the report says which files.
- **An export holds everything its exporter can see,** so a leaked file is a leaked workspace. It goes only to the person who asked, is never backed up, is deleted within 24 hours or as soon as their role goes, and is checked against their role at each download.

## Questions

1. **Who can export?**
   - *Recommended:* owners and admins export the workspace as they see it. Members export only their own Private pages, and guests nothing.
   - The other way lets every member export every page they can read, which is most of the workspace for most members.
2. **Other people's Private pages?**
   - *Recommended:* never, not even for owners, or for the operator's `admin export`. Private means private, and security.md says so today.
   - The other way gives owners everything, which would need a notice to every member first.
3. **Comments?**
   - *Recommended:* included, and brought back as replies by the importer, each starting with a line naming its original author and time.
   - The other way keeps the original authors as real authors. That needs a privileged import path and a signed export from the same server, and it lets a crafted file put words in a member's mouth if anything slips.
4. **Page history?**
   - *Recommended:* not in the first version. The export is the workspace as it is now. History can be added later as one exact document per version.
   - Including it now multiplies the export's size by the number of versions kept, up to a year's worth on Team.
5. **The trash?**
   - *Recommended:* left out. Restore what you want to keep before exporting.
   - The other way exports the trash in its own folder and imports it back to the trash.
6. **Import limits for our own format?**
   - *Recommended:* limits of its own, counted in pages, rows and bytes rather than files: 20,000 pages, 200,000 rows, page bodies within the 32 MiB page cap, and attachments counted against the destination's storage. They're tested at the limit and just past it.
   - The other way keeps the generic limits, which the timing workspace itself would pass.
7. **People's emails?**
   - *Recommended:* names only. Emails aren't in what members see today, and an export travels further.
   - The other way includes emails for owners, so they could invite people again after a move.
8. **Formula values in the CSV?**
   - *Recommended:* yes, computed at export over the exported rows, so the CSV is useful on its own.
   - The other way leaves those columns empty and only describes the formulas in the schema file.
