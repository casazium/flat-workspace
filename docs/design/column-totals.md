# Plan: totals under a table's columns

**Status:** proposed, 27 December 2026. An independent reviewer checked it against the code, and it was corrected. Waiting for approval; the questions are at the end.

## What it fixes

A table can't say what a column adds up to. People ask chat, which needs AI turned on, and then have nothing to check its answer against except an export to a spreadsheet.

## What people get

- **A line at the bottom of the table** with a figure under each column that has one. It stays in sight while the rows scroll. A table without any looks as it does today.
- **Choosing one:** click a column's name, then **Total**. Once the line is there, its empty places say "Add total", and pressing one does the same.

| Column | What it can show |
| --- | --- |
| Number | Sum, average, lowest, highest, filled in, empty |
| Date | Earliest, latest, filled in, empty |
| Checkbox | Checked, not checked |
| Formula, rollup | Sum, average, lowest, highest (dates too), filled in, empty |
| Name | The number of rows |
| Any other | Filled in, empty |

- **It follows the view.** With a filter working, the figures are for the rows shown, and the names' place in the line says so: "40 of 99 rows", whether or not a row count was chosen. A filter that has no value yet, or is still calculating, hides no rows and doesn't count as one.
- **It says what it is.** "Sum 5,628,000", not a bare number. An average leaves blanks out, as chat's does.
- **It keeps up** as values change, also offline and with other people's edits. It never uses AI.
- **Numbers look as in a number column:** the same commas, decimals and percent signs, with averages rounded as chat rounds them. Formula and rollup cells have no commas today; the figure under them does.

On a phone the names' heading can't be pressed, so the row count can be added there only once the line exists.

## Where the choice is kept

**In the view,** as `columnTotals`: a kind for each property that has one, and `title` for the names' column. Column widths already work this way ([decision 0161](../decisions/0161-column-widths.md)), and this follows them:

- Everyone sees the same choices, on every device. Two views of one database can differ.
- Only the choice is stored. The figure is worked out on each device, so nothing new is synced. No migration and no new sync rule.
- A change names only the column it touched (`total:<property>`), so it can't undo someone else's filter.
- An app from before 0161 sends the whole view without totals. The server keeps the ones it holds, as it does widths.
- **The server goes first.** Going back to an earlier server loses totals: it refuses changes to them, and drops those in any view changed there. Widths survive, as that server knows of them.
- **An app leaves out a view it can't read,** so the schema takes any short word as a kind, not a fixed list. Adding "median" later then can't make views disappear from older apps. An app shows nothing for a kind it doesn't know, or one that no longer fits the column's type, and leaves the choice stored.
- Exports and imports carry totals with their columns' new ids. Adding a total doesn't stop an import from being taken back: the import's mark leaves `columnTotals` out, as it does widths, which keeps the marks of earlier imports as they are.

**Who may choose:** whoever may edit the database. Someone who can only view may choose for themselves until they leave the page, as with widths. Their column menu, which has only the width today, gets the Total line too.

## Getting the figure right

- **Sums are exact.** Numbers are added as decimals, so 0.1 and 0.2 make 0.3. The formula engine's own sum isn't used: past 15 digits it rounds as it goes, so the same 50,000 rows gave 416,663,333.3333333 one way round and 416,663,333.33334 the other. Sorting a table must not change its total.
- **Averages are divided exactly too,** before rounding. Ordinary division shows 7.35 over 6 rows as 1.22, where chat says 1.23.
- **So it agrees with chat** for a stored column without a filter, once changes have synced. Chat can't read formulas, rollups or relations.
- **A cell that isn't ready is never skipped quietly.** If any cell of a formula or rollup shown has no result yet, the figure is replaced by the words the cells use: "Not available", then "Needs a newer app", then "Calculating…". Otherwise, if some have errors, it says "3 errors". If formulas couldn't be worked out at all, there is no figure, not a 0. Filled in and Empty count errors as filled, as filters do.
- **A value that doesn't fit the column's type,** waiting to be converted or set aside when the type changed, counts as empty.
- **A stored date that isn't a real day,** such as 31 February, counts as filled in and is left out of earliest and latest, as in chat.
- **Results that aren't numbers** (text, yes or no, lists) aren't added. If a formula column gives both numbers and dates, lowest and highest show no figure.
- **Nothing to work with:** the sum of no numbers is 0; an average, lowest or highest shows "–".
- **Amounts of money are added in full,** then shown with two decimals, so three cells of 0.004 each show 0.00 and total 0.01.
- **While an import is still adding rows,** the figure grows as they arrive. Otherwise a table reaches a device whole.
- **While a cell is open,** the rows are held still, and the figures are for the rows as drawn.
- **Guests** get figures only from rows already on their device. A rollup of a database they can't open counts no rows for them, so a figure under it can differ from a member's.

## Drawing it

- Rows are placed by position, so the line needs a spacer as tall as all the rows before it, or it would sit under the header. Working out the rows in sight, scrolling to a cell, Page Up and Down, and dragging a row all allow for its height, so no row is reached behind it.
- **A key pressed on a button in the table belongs to that button.** Today, with a cell selected, Enter on a column's name opens the cell instead of the menu. Totals would have the same fault, so this mends both.
- Screen readers hear it as the table's last row: "Sum of Income, 5,628,000". It isn't announced each time it changes. Tab reaches each figure; the arrow keys keep to the rows.
- On a phone each figure is at least 44 px high to tap. A figure too long for its column is cut off, with the whole of it in its tooltip and in the column's menu.
- **Speed.** Removing a filter already takes 190 of its 200 ms on the slow test profile ([decision 0054](../decisions/0054-database-performance.md)). So the rows are drawn first and the figures just after, and a press or a scroll works nothing out again. Adding 50,000 numbers with decimals took about 10 ms on a laptop. The build measures 10,000 rows with ten totals on the slow profile: the rows must stay within 200 ms, and the figures should follow within another 200.

The adding goes in `packages/formula`, which has no screen code.

## Left out for now

Totals on boards, per group, medians, and chat reading a view's totals. The narrow gap chat leaves before some numbers is a small pull request of its own.

## Tests

- **Sums and averages** (positive, negative, edge): whole, decimal, negative, very large and very small numbers; the same in any order; no rows, one, 50,000; all blank; compared with Postgres on the same values.
- **Each kind on each type,** with each state and error, mixed results, impossible dates, a type changed afterwards, a deleted and restored property, a hidden one.
- **The table:** choosing, changing and removing a total; filters that work and that don't, sorts, an open cell, someone else's edit, offline and back; the last row in sight; Enter, Delete and letters on a figure and a column's name with a cell selected; a viewer; a guest; screen-reader names; a wide table scrolled to its end.
- **The server:** a total for another database's property refused; an empty or long kind refused, an unknown short one kept; views from older apps keep totals; a total and a filter changed by two people both stay.
- **Together:** the same database asked through chat's tool and shown in the table gives the same figures; export and import keep totals; an import can still be taken back, one made before this too.
- **In four browsers:** add a sum, filter, edit a value, reload, scroll to the last row.

One pull request, with a decision record and a demo script.

## Questions

1. **Shared or personal?** Recommended: shared, in the view, as with widths and filters.
2. **Follow the filter?** Recommended: yes, with "40 of 99 rows" beside it. Otherwise the figure wouldn't match the rows above it.
3. **Hidden until someone adds one?** Recommended: yes. A line under every table would be clutter in tables that are only lists.
4. **Boards, groups and medians later?** Recommended: yes, once a team asks.
