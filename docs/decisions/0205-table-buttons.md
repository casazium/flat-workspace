# 0205: Buttons for a table's rows and columns, and a table two people change at once

- Status: accepted
- Date: 2026-12-31
- Follows: [0204](0204-tables-stay-whole.md), [0076](0076-phones.md), [0007](0007-page-bodies.md)
- Evidence: `packages/editor/src/tiptap/table-actions.test.ts`, `apps/web/src/workspace/TableControls.test.tsx`, `apps/web/src/workspace/table-together.test.ts`, `apps/sync/src/mend.test.ts` and `apps/web/e2e/table-buttons.spec.ts`

## Context

A table on a page could gain a row by pressing Tab in its last cell, and a column only by pasting. Neither could be moved, and a header could not be made.

Buttons for this make an old fault likelier. When one person adds a row while another adds a column, each change is right by itself, and together they leave the new row a cell short. The page service refuses a table whose rows differ in width, so whoever came second had the page reloaded and that change offered back as text.

## Decision

**The row and the column the cursor is in each have a button, with a menu:** insert on either side, move, delete, and for the first, use as a header. A "+" at the right and bottom edges adds a column or row, also while the mouse is over a table the cursor isn't in. "/" in a cell lists the same things, and no longer lists blocks a cell can't hold. Nobody who can only read has the buttons.

**A header stays at the top, or the left.** What is added or moved there becomes the header, and what was there an ordinary row or column. Only deleting takes it away.

**The page service evens out a table that was there before and that a change leaves uneven,** in the same step as the change, so that it is stored and sent on whole:

- what the change did to the rows its author had says which column the rows they hadn't seen lack or have too many, and where
- a new row from someone who hadn't seen columns come or go is read as the table last was when it was that wide. The service remembers this for as long as the page is open there, with the last 50 columns deleted
- a missing cell is added empty, a header or not and aligned as its column is
- a cell of a deleted column is taken out if it is empty. If it has words, the column stays, empty in the other rows: nothing written is taken out
- a table left without cells keeps one

What most rows have doesn't decide it: several rows added at once would outvote a new column, and words would end up beside the wrong ones.

It puts in and takes out no more than 1,000 cells for one change. A new table that is uneven, or one with anything but rows of cells in it, is refused as before: that is a fault in what sent it, not two people at once.

**A device takes a page with an uneven table,** as it can have one for a moment, until the mended one arrives. Before, a page opened in that moment was given up as damaged, along with edits not yet sent.

**On a phone, a table too wide for the screen scrolls within the page,** and the app around it stays still. There, a table that can be changed has room left around it for its buttons, which take a touch of 44 by 44 px. An empty column is at least 40 px wide.

**Cells turn into headers, or back, in a step of their own,** before the row or column beside them is added or moved. In one step, the shared document is written as if the new first cell were the old one with its words taken out, and what someone else types in the old cell lands in the new. One undo takes both steps back.

## Alternatives considered

- **Devices evening the table out.** Two of them would do it at once, each adding cells. 0204 set the page service aside because it would change pages by itself; what it changes here is only what it would otherwise refuse.
- **The editor library's table extension.** It brings its own document format, with merged cells.
- **Dragging rows and columns, setting widths by hand, merged cells and sorting.** Left out. Widths and merged cells would change the document format, and databases sort.

## Consequences

- How many cells a new row has is all that says what its author had seen. When the table was that wide more than once, as after one column came and another went, or one was moved, the latest is taken. When it never was, as when two people change its columns at the same time, or after the service closed the page and opened it again, it's a guess. The row's words can then be a column to the side. A row added with a connection is empty when it arrives, so this takes a row written without one.
- When two people add a column in the same place at the same moment, the two can come out the other way round in a row that one of them, or the page service, had just added. What either typed there before seeing the other's is then a column to the side.
- When someone types in an empty row or column as another deletes it, what was typed goes with it, as with any block.
- When someone types in a cell of a row or column as another moves it, what was typed is lost, as with any block that is moved: moving is deleting and putting in again.
- A column that stayed because of another's words counts as new from then on. A row from someone who was away since before other columns came can then have its words a column to the side.
- When someone undoes deleting a column that stayed because of another's words, their column comes back beside it, and not as one with it.
- When two people move the same row or column at the same moment, the second's change is refused and offered back as text, as with any block moved twice. In a table of two rows, the words can be there twice instead. Giving the later copy new ids would mend the first, for all blocks, and is work of its own.
- When each of two people deletes the column the other leaves, the table goes, for both.
- A page service from before this refuses what this one mends, which matters only during an update.
