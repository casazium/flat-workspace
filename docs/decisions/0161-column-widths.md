# 0161: Column widths are part of a view

- Status: accepted
- Date: 2026-12-26
- Plan: [column-widths.md](../design/column-widths.md)
- Evidence: `packages/schema/src/view-parts.test.ts`, `apps/server/src/upload/databases.test.ts`, `apps/web/src/database/columnWidths.test.tsx`, `apps/web/src/database/widths.test.ts`, `apps/web/src/database/grid.test.ts`, `apps/web/e2e/column-widths.spec.ts`

## Context

Every column was 180 px and the names' column 280 ([decision 0048](0048-table-view.md)). A longer value was cut off, and someone who could only view had no way to read the rest.

## Decision

**A view keeps its columns' widths**, as `columnWidths`: whole pixels by property id, or `title` for the names' column. Everyone who sees the view sees them. No migration: a view is stored as JSON. A column without a width has the usual one, and a view without any has no `columnWidths` at all.

**Someone who can only view may widen for themselves.** Nothing is saved, and it is forgotten when they leave the page.

**A change to a view names what it changed.** A device used to send the whole view, and the last one to arrive won, so widening a column offline would have undone a filter someone else added meanwhile. Now the change's `props` list the parts it touched (`filters`, `width:<property>` and so on), and the server applies only those to the view it holds, as it already does for the cells of a row ([decision 0046](0046-database-write-contract.md)). This covers every change to a view, not just widths. The merged view is checked whole.

**An app from before this sends a whole view without widths, and the widths stay.** That is why the field is optional and never given a default: its absence is how the server tells such an app apart. An old app that reads a view with widths ignores them.

**The server goes first.** An older server refuses a named change to a view, and the device would list it under "Couldn't save". The server and the web app are deployed together, so this matters only when going back to an earlier server, which leaves already loaded apps unable to save changes to views until they load again.

**Stored widths run from 1 to 10,000, wider than the app draws (60 to 800).** An app leaves out a view it can't read. Had the schema held today's bounds, raising them later would make views disappear in apps not yet updated.

**The names' column always leaves 120 px beside it**, as it stays in place while the rest scrolls. On a phone it keeps its 150 px, and no other column is wider than fits beside it.

**Saving is grouped.** A drag, a fit and a reset save at once. Repeated presses of Narrower, Wider or the keys save once, 0.6 seconds after the last, or when the view or page is left.

## Choices beyond the plan

- **A deleted property keeps its width**, for when it is restored. Copies, exports and imports carry only widths of the columns that go with them.
- **Two quick presses are counted from the presses themselves**, not the browser's double-click, which isn't sent after a press that is kept from selecting text.
- **A drag counts what the hand moved and what the drag itself scrolled**, never where the table is scrolled to. Narrowing the last column makes the browser scroll back, which would otherwise narrow it again and again.
- **A press that moves 3 px or less isn't a drag**, so a double-click by an unsteady hand still fits the column.
- **A finger has the menu, not the edge.** On a touch screen the edge is hidden: a strip wide enough for a finger would cover the column's name.
- **A width isn't a change that keeps an import from being taken back**: it is no one's work lost.

## Consequences

- Where each column starts is added up on each drawing (at most 200 columns), and the ones in view are found by halving. Scrolling 2,000 rows of 101 columns took the same time as before in Chromium and WebKit, about 17 ms a step (one frame).
- On a phone, a long value still doesn't show whole in the table; opening the row shows it. Wrapping text in cells is not part of this.
- A menu's Fit reads the first 2,000 rows of the view and those on screen. A longer value further down stays cut off, with the whole of it in its tooltip.
