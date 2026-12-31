# 0062: The import screen, and readings a member chooses for a CSV column

- Status: accepted
- Date: 2026-12-11
- Evidence: `apps/web/src/imports/` (`ImportScreen.tsx`, `client.ts`, `model.ts`), `apps/web/src/workspace/Workspace.tsx` (`/import`), `apps/web/src/check/GroupView.tsx`; `packages/import/src/readers/readings.ts`, `src/screen.ts`; `apps/server/src/imports/jobs.ts` (preview, choices, `mine`), `plan.ts` (readings, `top`), `write.ts`; `apps/web/e2e/import.spec.ts`
- Plan: [M4](../design/m4-import.md), PR 3 of 5 (answer 1: the screen says plainly that files are uploaded)

## Context

PR 2 built import jobs behind an API. Members need a screen: drop an export, choose where it goes, see what carries over, confirm how each CSV becomes a database, and follow the job. The plan also brings in the CSV values the readers keep as text because they can't tell which reading is meant: grouped numbers (1,234.50 or 1.234,50), currency, slash and dot dates (day or month first), and null tokens. Since PR 2, the preview offered only the inferred type or text.

## Decision

- **Where**: `/import` in the workspace, linked from the sidebar's footer for members. Guests see neither, and the server refuses them anyway. Offline, the screen says it needs a connection.
- **Steps**:
  - Choose the destination: the top level, the member's Private pages, or under a page. The list holds pages, not databases, rows or the trash.
  - Drop or pick a ZIP, a folder or files, using the check page's drop code.
  - Name the export. The default is the ZIP's name, the one folder, or the first file whose name says something (not "index" or "readme"). The name is the source key later re-imports match.
  - Upload and read. While the files go, the screen says to keep the tab open; once they're uploaded, the import carries on without it.
  - The preview shows the check page's report. It is computed on the server from the same bundle (`preview.check`) and drawn with the check page's components.
  - Per table, the member chooses the title column and how each column reads. Each reading shows the column's sample cells as it would make them ("1.234,50 € → 1,234.5").
  - Start, then follow the progress, which polls the job every second.
  - The result links to what the job made under the destination (`result.top`) and lists what wasn't imported, and why.
- **Uploads resume.** Pieces of up to 8 MB go one file at a time, each from where the server holds it: a 409 naming `received` moves the upload there. A dropped connection, a 5xx or a piece still arriving is retried four times, waiting 0.5, 1, 2 and 4 s. Anything else, such as storage full, a file too large or the job gone, stops the upload with the server's reason. Dropping the same export onto a job still uploading sends only what's missing.
- **Coming back** shows the workspace's open import, else the member's latest one until they put it away. The id of the import put away is kept in the device's storage. So a closed tab, a reload or another device finds the import where it is, and a result isn't lost because the tab closed before it arrived. Another member's open import shows as theirs. Only the member who started it can upload to it and start it (`mine` in the job view), and owners and admins can cancel it.
- **Readings** (`packages/import`, `readings.ts`; pure, shared by the server and the screen):
  - `number`: a dot for decimals, with commas, spaces or apostrophes between thousands.
  - `number-comma`: a comma for decimals, with dots, spaces or apostrophes between thousands.
  - Either takes a currency sign ($ € £ ¥) before or after, and a minus.
  - `date-ymd`, `date-dmy`, `date-mdy`: slashes, dots or dashes. Two-digit years mean 1970–2069.
  - Under any reading but text, an empty cell and a null token (n/a, null, none, -) are left empty.
  - A whole number with a leading zero ("007") and more than 15 significant digits don't fit, so a code is never turned into a number.
- **Only readings that fit every cell are offered.** The server works out each column's readings from all its rows when it reads the export (`readings`, minus the one that would repeat the inferred type), with three sample cells. The start route accepts the inferred type, text, or one of those readings, and refuses anything else naming what is allowed. The planner reads each cell again with the chosen reading, so a value is never dropped to make it fit. One that somehow doesn't fit fails the job as a server problem rather than writing nothing.
- **The app's bundle doesn't take in the readers.** The screen imports `@workspace/import/screen`: drop handling, readings and the report's types, none of which parse. The check page's model moved to it as well.

## Alternatives considered

- **Readings worked out in the browser**: the browser doesn't have the rows (the export is read on the server), and the server must check the choice anyway, so it lists the readings and the screen only shows them.
- **Offering every reading and letting the server refuse a misfit at start**: the member would learn of a misfit only after choosing it. Listing only readings that fit means every option shown works.
- **Guessing day or month first from the values**: 01/02/2024 is ambiguous, and a wrong guess silently moves every date. When both fit, both are offered and the member chooses; when only one fits (a 25 in the first place), only that one is offered.
- **Streaming progress (server-sent events)**: polling once a second is enough for a job measured in seconds to minutes, and works through every proxy.
- **A wizard over several pages**: one screen keeps the report, the choices and the start together, and a reload lands in the same place. ([Decision 0198](0198-the-import-in-steps.md) changed this: the screen now shows one step at a time, and a reload still lands in the same place.)

## Consequences

- A member can bring in an export without help: a ZIP of 1,000 pages and a 5,000-row table imports in about 15 s in Chromium and 24 s in WebKit on a developer machine (`e2e/import.spec.ts`). PR 5 measures it on staging-sized hardware.
- A column whose cells don't all fit one reading stays text. A member who wants it typed fixes the stray cells and imports again, which needs PR 4's re-imports, or changes the property's type after the import (M3).
- Columns of other types (checkbox, select, URL) are offered as found or as text, not converted between them; the readers' inference already picks them when every cell fits.
- The upload stops if the tab closes before it's done. Dropping the export again sends only the rest.
- The sidebar's footer now wraps, holding five links for owners and admins.
