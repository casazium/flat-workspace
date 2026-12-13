# 0075: Templates

- Status: accepted
- Date: 2026-12-13
- Evidence: `packages/templates/` (`types.ts`, `instantiate.ts`, `pages.ts`, `databases.ts`, `index.ts`); `apps/server/src/templates/` (`copy.ts`, `route.ts`); `packages/db/migrations/0029_templates.sql`; `apps/web/src/workspace/TemplatePicker.tsx`, `Workspace.tsx`, `api.ts`; `apps/web/e2e/templates.spec.ts`
- Plan: [M1b](../design/m1b-workspace.md), PR 4 of 5

## Context

The plan's "Templates" section names the ten templates, where they live, who may use them, and that asking twice makes one copy. This record keeps what building it decided where the plan left a choice.

## Decision: the package

- **`@workspace/templates`, no new dependency.** It depends on `@workspace/schema` and `@workspace/formula` only, and imports no editor library, so the server and the web app both use it. Its tests also use `@workspace/editor` (to load each body with our schema) and `@tools/clean-room` (to scan every template).
- **A template is written in our own terms, with keys in place of ids.** Pages, databases, properties, options, views and rows have keys; a body is a short list of our block types (paragraph, heading, lists, to-do, toggle, quote, callout, divider, table, a link to another page of the same template). Placeholders: the person (a mention, or a person cell), and a day as the person's today plus some days (a mention, or a date cell).
- **`instantiate(template, fill)` makes the copy**: every id from the caller's `fill`, sort keys after the sibling it's given, each formula turned into its stored form by `toStored` against its database's properties and rows' names, as the device and the server read it, and the copy's pieces in the order an upload can write them (pages, parents first, then properties, formulas, views, rows and links). A template with a mistake (a key it doesn't define, a formula that doesn't read, a link written from both sides of a two-way relation, a cell its property can't hold) throws; the package's tests run every template through it.
- **The ten** are the plan's: Meeting notes, Weekly team plan, Project brief, Project tracker, Task board, Decision log, Team handbook, Onboarding checklist, Customer list and Content calendar, in that order in the picker. Five hold databases, each with at least two views (a table and a board). Project tracker is a page with two databases, Projects and Tasks, linked both ways; Projects counts its tasks (a rollup of the related rows' names, `count`) and shows the days left to its target date (a formula); Tasks shows whether one is overdue (a formula). Customer list shows the days since the last contact (a formula). All text is ours, and the sample rows use example names and the documentation domains `example.com`, `.org` and `.net`.
- **The tests also compute** every formula and rollup over the sample rows with our evaluator, and require a value, not an error, in every cell. The update gate checks every body in the server's test that copies all ten. (Doing so found that the evaluator needs each database's title among its properties, as the app already gives it.)

## Decision: copying on the server

- **`POST /api/templates`** with `{ requestId, template, destination, parentId?, today }`. Members only: a guest gets 403, whatever they can edit (the plan's question 9). The destination is the workspace's top, the person's Private section, or a page they can edit. It is checked first: a page they can't see, in another workspace, or trashed (packages/access gives a trashed page no access) is 404; one they can only view is 403; a database, a row, or a destination and `parentId` that disagree is 400. An unknown template, a malformed request id or an implausible day is 400. 201 with `{ pageId }`; a repeat answers 200 with the same page.
- **One upload as the member, with every check their own edits get** (`applyUpload`, as imports write). In the same transaction, through its `within` hook: the pages' bodies (`storedBody`, so the update gate checks each) and the request's record. Anything refused rolls all of it back: no page, no body, no record. The place is then checked again, so a page trashed or moved while the copy was made answers as the first check would (404); otherwise a refusal for access answers 404 ("you can no longer add pages there"), and any other 409 with the first refusal's reason. An operation the ledger already holds counts as written only if it was applied then: a refusal recorded earlier under the copy's install id is still a refusal.
- **Asking twice makes one copy** (migration 0029, `app.template_request`). The device makes a request id (24 random base64url characters; the server takes 16 to 64 of `A-Z a-z 0-9 - _`). Every id in the copy is derived from the person, the request id and the piece's key (SHA-256, 22 base64url characters), so a repeat is the same operations with the same ids. The record is read first and answers a repeat. Two identical requests at once: the second waits on the first's rows in the write ledger, finds them taken when the first commits, then can't write the record, rolls back, and reads the first's record. The same id for another template or place is refused with 409, sent later or at the same moment. A repeat is answered before the day is checked, so a retry after midnight still opens its copy. The record is kept per person, and kept if the copy is deleted (it names the page without referring to it), so an old retry never makes a second copy; it goes with the person's account or the workspace.
- **The person's day**, sent by the device, is accepted if it's the server's UTC day, the day before or the day after (time zones run from 12 hours behind UTC to 14 ahead), and refused otherwise: a device whose clock is wrong would date the copy wrongly too.
- **Where it goes among its siblings.** After the last sibling's sort key, skipping keys that aren't ours (the upload takes any text up to 200 characters, so one member's odd key can't stop everyone's copies), with six characters derived from the person and the request added, so copies made at the same moment into one place, which all read the same last sibling, don't tie, and a repeat makes the same key. Near the longest key the characters are left off; with no room at all after the last sibling, 409 ("move it and try again").
- Rows written count toward the bulk-write compaction like an upload's (`onRowsWritten`).
- **20 copies a minute per person**, counted on each server (as search is): far more than anyone starts by hand, few enough that a loop can't flood the workspace. Beyond it, 429.

## Decision: the picker

- **A blank page is still one click:** "+ New page" is unchanged. The plan has New page offer the templates; a separate button keeps New page one click, as the plan also asks. Beside it, "+ From a template" opens the picker: a blank page first (made on the device, so it works offline), then the ten, each with one line about it, and a choice of place (the workspace, Private, or inside the open page if the person can add to it).
- **An empty workspace shows the picker as its page** to members; guests see what they saw before. It stays until a page is opened, even once a copy arrives by sync, so a message and its Try again don't vanish when the workspace stops being empty.
- **Templates need a connection and say so**: offline (the browser says so, or the workspace opened from the device), their buttons are off, with "Templates need a connection to the server. A blank page works offline." An empty workspace opened offline before its first sync shows what it did before ("No pages yet. Create one to start writing."), since it can't tell yet that it's empty.
- **Trying again is safe.** Each choice is one request with its own id; after a failure that isn't a refusal (no answer, or the server's own trouble), Try again sends the same id, so a copy the server made but couldn't answer for is the one that opens. After a refusal (4xx), the next try is a new request. The workspace keeps the unanswered request for its pickers, so a retry from the dialog after the empty workspace's picker sends the same id; choosing another template or place, a copy that's answered, or another workspace starts a new one. Each workspace has a picker of its own, so a copy in progress in one never answers in another.
- **The dialog** takes the focus when it opens and gives it back when it closes; Escape closes it, as Cancel does, but not while a copy is being made. "Making a copy of …" is said to screen readers as it starts. A server error's message isn't shown, only that the server had a problem.
- **Opening the copy.** The copy reaches the device through sync a moment after the answer. Until it does, its page says "Opening…"; after 30 seconds without it, it says the page isn't in the workspace, as for any page that isn't. Once it has arrived it's a page like any other.

## Not done

- Saving your own page as a template, and a gallery (out of M1b's scope).
- Templates for guests (question 9).
- Copies made offline: a template's copy is made by the server.

## Consequences

- One more table, `app.template_request`, a row per copy.
- Changing a template changes only copies made after; copies already made are ordinary pages.
- A new template is a change to `packages/templates` and its tests, nothing else.
