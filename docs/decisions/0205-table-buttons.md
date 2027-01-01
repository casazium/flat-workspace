# 0205: Buttons for a table's rows and columns, and a table two people change at once

- Status: accepted
- Date: 2026-12-31
- Follows: [0204](0204-tables-stay-whole.md), [0076](0076-phones.md), [0007](0007-hocuspocus-page-bodies.md)
- Evidence: `packages/editor/src/tiptap/table-actions.test.ts`, `apps/web/src/workspace/TableControls.test.tsx`, `apps/sync/src/mend.test.ts` and `apps/web/e2e/table-buttons.spec.ts`

## Context

A table on a page could gain a row by pressing Tab in its last cell, and a column only by pasting. Neither could be moved, and a header could not be made.

Buttons for this make an old fault likelier. When one person adds a row while another adds a column, each change is right by itself, and together they leave the new row a cell short. The page service refuses a table whose rows differ in width, so whoever came second had the page reloaded and that change offered back as text.

## Decision

**The row and the column the cursor is in each have a button, with a menu:** insert on either side, move, delete, and for the first, use as a header. A "+" at the right and bottom edges adds a column or row, also while the mouse is over a table the cursor isn't in. "/" in a cell lists the same things, and no longer lists blocks a cell can't hold. Nobody who can only read has the buttons.

**A header stays at the top, or the left.** What is added or moved there becomes the header, and what was there an ordinary row or column. Only deleting takes it away.

**The page service evens out a table that was there before and that a change leaves uneven,** in the same step as the change, so that it is stored and sent on whole:

- rows go to the width most of them have, the wider of two as common
- a row that is too narrow gets empty cells, where the change added its columns if that can be told, and otherwise at its end
- a row that is too wide loses empty cells only, and where it has too few, the other rows grow: nothing written is taken out
- a table left without cells, as when each of two people deletes what the other leaves, keeps one

It adds no more than 5,000 cells for one change. A new table that is uneven, or one with anything but rows of cells in it, is refused as before: that is a fault in what sent it, not two people at once.

**A device takes a page with an uneven table,** as it can have one for a moment, until the mended one arrives. Before, a page opened in that moment was given up as damaged, along with edits not yet sent.

**On a phone, a table too wide for the screen scrolls within the page,** and the app around it stays still. There, a table that can be changed has room left around it for its buttons, which take a touch of 44 by 44 px. An empty column is at least 40 px wide.

## Alternatives considered

- **Devices evening the table out.** Two of them would do it at once, each adding cells. 0204 set the page service aside because it would change pages by itself; what it changes here is only what it would otherwise refuse.
- **The editor library's table extension.** It brings its own document format, with merged cells.
- **Dragging rows and columns, setting widths by hand, merged cells and sorting.** Left out. Widths and merged cells would change the document format, and databases sort.

## Consequences

- When a row with words in it was added without a connection, while someone else added a column in the middle, its words can end up one column to the side: nothing in the change says which column its author hadn't seen. A row added with a connection is empty when it arrives, so this doesn't happen there.
- When someone types in an empty row or column as another deletes it, what was typed goes with it, as with any block.
- Moving a row and typing in it at the same moment from two devices can mix the two, as moving any block can.
- A page service from before this refuses what this one mends, which matters only during an update.
