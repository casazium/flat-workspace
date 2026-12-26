# Column widths

**Status:** built, 26 December 2026 ([decision 0161](../decisions/0161-column-widths.md)). The plan was checked against the code by an independent reviewer. The three questions at the end were answered as recommended.

## What it fixes

Every property's column is 180 px and the names' column is 280 (150 on a phone). A longer value is cut off, and nothing in the table shows the rest except opening the cell, which a viewer can't do.

## What people get

- **Drag a column's right edge** in the header to change its width, the names' column included. The column follows the pointer; letting go saves it once, and Escape or a cancelled touch puts it back. Near the table's right edge, the table scrolls as the drag goes on.
- **Double-click the edge** to fit the longest value and the column's name.
- **In the property's menu,** a Width line: Narrower, Wider, Fit to values, and Reset. That is the way by touch, where an edge is too thin to hold, and by keyboard. The names' column gets a small menu with only that line. So does a viewer, for every column.
- **Shift+Alt with the left or right arrow** changes the selected cell's column by 20 px, the names' column too. Alt with up and down already moves rows. Alt with left alone is Back in some browsers.
- **A value that is still cut off shows whole in a tooltip** when the mouse rests on it.
- From 60 px to 800. The names' column starts at 160, since the drag handle, Open and × share it.
- **The names' column is never drawn wider than leaves 120 px beside it,** whatever is stored. It stays in place while the rest scrolls, so a wide one in a small window would hide every other column and its own edge.

## Where widths are kept

**In the view,** beside its filters and hidden properties, as `columnWidths`: a width for each property that has one, and `title` for the names. A column without one is as wide as today, so nothing changes until someone drags.

- Everyone sees the same table, on every device, and offline. Two views of one database can differ.
- No migration and no new sync rule, so no device has to download anything again. Copies, templates, exports and imports carry views already; each must also renumber or leave out the ids in `columnWidths`. Undoing an import compares views with what it made: it leaves widths out, or widening one column would make it keep the table.
- **Only what changed is sent.** Today any change to a view sends the whole view, so widening a column offline could undo a filter someone else added meanwhile. Cells already say which of them changed, and views will too: the server changes only those settings, and for widths only those columns. The device builds the change from the view it holds, not from the one last drawn.
- **Holding a key or pressing Wider several times saves once,** when it stops, or on leaving the page or the view.
- **An older app doesn't know the field** and would send the view back without it. So a view that arrives without `columnWidths` keeps the widths the server holds. Reset says so, and isn't a missing one.
- **The bounds are the app's, not the schema's.** An app leaves out a view it can't read. If the schema refused 900 px, raising the maximum later would hide views from older apps. The schema takes any whole number from 1 to 10,000, and the app draws it between its own bounds.
- A width for a property that was since deleted stays, and is used again if it's restored.

**Who may change them:** whoever may edit the database, as with filters. A viewer can drag too, for themselves, in the view they're on, until they leave the page: nothing is saved.

**On a phone,** the names' column stays 150 px whatever is stored. Other columns use their width, up to what fits beside it, so a whole column can always be seen.

## Drawing

`grid.ts` finds a column by dividing by 180. It will use each column's left edge, added up once when widths or columns change, with a binary search for the first in view. Rows keep one height, so their arithmetic stays. While an edge is dragged only the header and the rows on screen are drawn again, as when scrolling.

Fitting measures text without drawing it, for the first 2,000 rows of the view and those on screen. Measuring 50,000 rows with formulas could freeze the page.

## Limits

- An app from before this change still sends whole views, so it can undo someone's filter as it can today, but not a width.
- If two people change the same column's width, the one that arrives last wins.
- Rows stay one line high. Wrapping long text needs rows of different heights, which changes scrolling for every table.

## Tests

- **Widths and scrolling** (`grid.test.ts`): no columns, one, 200; all narrow, all wide, mixed; scrolled to each end and past it; the same answers as today when no width is set.
- **The table:** dragging, letting go outside the window, Escape, a second finger, double-click, keys, the menu, a viewer switching views, the names' column in a small window, a cancelled touch, a column removed or hidden during a drag, a cell open for typing while a column changes, a phone.
- **The server:** a width for another database's property, text, zero, negative and fractions refused; a view from each older app keeps the widths; Reset clears them; a width and a filter changed by two people both stay.
- **Together:** an export and its import keep widths (templates make their views afresh, so they have none); an import is undone after a column was widened; two people at once; offline and back.
- **In four browsers:** widen, reload on a second device, fit, and scroll a wide database to its end.
- Scrolling time on a wide database, before and after.

One pull request, with a decision record.

## Questions

1. **Shared or personal?** Recommended: shared, in the view, as above. Personal widths would let each person arrange their own, but everyone would have to widen the same column.
2. **Can a viewer widen columns for themselves until they leave the page?** Recommended: yes.
3. **Leave wrapping long text for later?** Recommended: yes. Widening, fitting and the tooltip cover most of it.
