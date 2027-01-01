# 0204: Tables stay whole

- Status: accepted
- Date: 2026-12-31
- Follows: [0160](0160-pasted-blocks.md), [0064](0064-fidelity-and-acceptance.md)
- Evidence: `packages/editor/src/tiptap/tables.test.ts` and `apps/web/e2e/page-tables.spec.ts`

## Context

Every row of a table on a page has as many cells as the others, and a cell holds paragraphs only. The page service refuses a page where that isn't so, and the page then stops saving. The editor library doesn't know the first rule, and the second it kept by cutting tables in two. So these went wrong:

- pasting a table with merged cells, or with a list, heading, picture or line across in a cell
- deleting, typing or cutting over a selection that runs across cells
- pasting part of one of our own tables, in a cell or anywhere else

## Decision

**A pasted table is put in our shape before it is read,** much as an import does it. The text of a merged cell stays in its first cell, and the cells it covered are empty. In a cell, lists, headings, quotes and code become paragraphs. Pictures and files go below the table, and so does a small table in one cell of it. A caption goes above it. When a table only lays out others, as in emails, what its cells hold goes one after the other. A table that filling would take past 20,000 cells becomes lines of text: a cell takes about 100 bytes, and the page service refuses a change of more than 8 MB.

**Deleting, typing or cutting across cells empties them, and the cells stay.** Delete leaves them selected. Delete again, on whole rows, removes the rows, and the table with the last of them.

**Copying across cells copies whole rows,** with the cells that weren't selected empty. Cells of one row are copied as just those. The copy says how many empty cells were put before the first, so cells cut and pasted back go where they were.

**Pasting a table in a cell fills the cells from there on,** adding rows and columns as needed. Empty cells in what is pasted, or with only spaces, change nothing. Anything else pasted in a cell is added as paragraphs, and what a cell can't hold goes below the table. Dropping in a cell does the same.

**After any other change on this device, its tables are evened out** with empty cells at the ends of short rows, or at the start of a row that a deletion from above the table ends in. Changes that arrive from others are left alone, so that two devices never mend the same table at once.

## Alternatives considered

- **Merged cells in our format.** It changes the document format, which takes two releases, and import, export, search and every client would have to know them. Nobody has asked.
- **Evening out only.** It keeps the page saving, but cells move: deleting from the end of one row into the next would pull the rest of that row up.
- **The editor library's table extension.** It brings its own schema, with merged cells, and selecting by cell. It is the right thing to weigh if people ask for buttons to add and remove rows and columns.
- **The page service evening tables out itself.** It would change people's pages by itself, and two devices could still disagree.

## Consequences

- Pasting a table over cells replaces what they hold, as a spreadsheet does. One undo brings it back.
- When two people change the shape of one table at the same moment, the joined result can still be uneven. That was so before, and is rarer than what this mends. [0205](0205-table-buttons.md) mends it.
- Deleting from inside one table into another joins the two rows, which can make a table wider.
- What a merged cell looked like is lost.
