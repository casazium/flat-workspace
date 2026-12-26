# 0048: The table view on the device

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 3.
  - `apps/web/src/database/`: `grid.ts`, `cells.ts`, `Cell.tsx`, `DatabaseTable.tsx`, `PropertyMenu.tsx`, `RowProperties.tsx`, and their tests.
  - `apps/web/src/rows/databases.ts` and `databases.test.ts`, which run on PowerSync's real upload queue.
  - `apps/web/src/workspace/Workspace.database.test.tsx` and `unsaved.database.test.ts`.
  - `apps/web/e2e/databases.spec.ts`, which runs on the whole stack in Chromium and WebKit.

## Context

[Decision 0047](0047-database-storage-and-writes.md) put databases in Postgres, with streams and upload checks. PR 3 is the first screen on top of them. It covers making a database, a table that stays fast at the plan's 50,000-row limit, editing every type a person edits, changing properties, rows opened as pages, and refused edits listed under "Couldn't save".

## Decision

**Virtualization is ours, with no new dependency.**
- Rows are 34 px and columns 180 px (the title column 280 px), unless the view gives a column a width of its own ([decision 0161](0161-column-widths.md)). The visible window is arithmetic (`grid.ts`, about 60 lines).
- The table draws the rows and columns in view, plus six either side. Each is placed absolutely, inside a box as tall as the whole table.
- The header and the title column are sticky.
- A general virtualizer would add measuring and variable sizes that the table doesn't use, and it would need its own license review. If views with wrapped text need variable heights (M3 PR 5), revisit this then.
- The table is an ARIA grid with `aria-rowcount` and `aria-colcount`. Each cell is labelled with its property and row.
- Keys:
  - arrows, Page Up and Page Down, Home and End move the active cell;
  - Enter or F2 edits it, and typing edits it starting with the typed character;
  - Space toggles a checkbox;
  - Delete or Backspace clears a cell (but never a title);
  - Escape cancels an edit.
- "+ New row" moves focus to the table at once, so a person can type a new row's name straight away. The end-to-end test found that otherwise keys pressed before the row arrived pressed the button again.

**Cell rules are shared with the server.**
- `apps/server`'s `cells.ts` moved to `@workspace/schema/cells`. The editor parses typed text into the values the upload check accepts: `parseCell` in `apps/web/src/database/cells.ts`.
- A value the type can't hold keeps the editor open and gives the reason ("Enter a number."), and nothing is written.
- Values set aside by a type change (`unconverted`), or that don't fit their property yet, show greyed with the reason in a tooltip, until the cell is written again.
- Relations, formulas and rollups show "—" and can't be edited or retyped until their own PRs.

**Writes.**
- A cell edit updates `cells` and puts the edited property ids in the write's metadata (`props`), as decision 0046's contract says. The server applies those keys alone.
- New select options and the cell that names them are written in **one transaction**, property first. With two transactions, a quick second edit could land between them, which the browser check found.
- Properties are added with a free name ("Property", "Property 2", …) and opened for naming. Names follow the server's rule (`isValidPropertyName`, unique among live properties).
- Deleting a property sets `deletedAt`: the table offers Undo, and lists deleted properties to restore.
- Moving a property swaps its position with its neighbour's.

**Rows are pages.**
- Rows are left out of the sidebar's lists (`kind IS NOT 'row'`), so a large database doesn't flood the sidebar. They are kept in the trash, where they can be restored (M3 plan, question 2).
- Opening a row opens its page, with a link back to its database and its properties above the text. A row has no Share or Move: it goes where its database goes.
- A device that doesn't hold the row, or holds it in a trashed database, says the page isn't in the workspace.

**"Couldn't save" names database changes** by what they changed: "Editing “Row 1”", "Adding the property “Status”", "New database “Tasks”", and so on. The names are read from the device when the list is shown. A row that the server's state took off the device is named "a row".
- A row or database that is gone reads as "The database or row isn't here any more."
- A change skipped behind an earlier refused one reads as "An earlier change to the same row or property wasn't saved."
- Other refusals give the server's reason as a sentence.

**Guests** don't make databases, and a database shared with a guest opens as a page without its table, until guests get databases in M3 PR 6. Permission checks stay on the server; the client only hides what would be refused.

## Consequences

- The table's speed doesn't depend on the row count. The component test draws 24 of 10,000 rows, and scrolling to row 5,001 draws only the rows around it.
- Changing a cell rule changes it for both the client and the server, in one package and its tests.
- Variable row heights, column resizing and frozen columns other than the title wait for views (PR 5).
