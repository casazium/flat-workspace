# 0199: An export imported again starts with its last table choices

- Status: accepted
- Date: 2026-12-31
- Changes: [0198](0198-the-import-in-steps.md) (the import in steps)
- Evidence: the end of `apps/server/src/imports/imports.test.ts` and of `apps/web/src/imports/ImportScreen.test.tsx`; "a messy folder" in `apps/web/e2e/import.spec.ts`

## Context

The import screen suggests trying an export privately, taking it back, and importing it for the team. Everything chosen for its tables in the trial was forgotten: a price read as a number was text again, and whoever didn't notice got columns of text.

## Decision

When an export is read, each of its tables starts with what was chosen for it the last time the export was imported, and the screen says so under the table. Such a table is always among those to decide on, so nothing is chosen for anyone unseen. The member can change any of it.

- **What counts as the same:** the same name of export in the same workspace, the same path in it, and columns of the same name. The columns can have moved.
- **Which last time:** the latest of the imports for the team and the member's own private ones, whether or not it was taken back. Another member's private import is never looked at.
- **What is filled in:** how each column reads, the column the row titles come from, and whether a folder becomes a database or pages. A reading that no longer fits every cell is left out, and that column starts as found. If the column that titled the rows is gone, the first one still read as text does.
- **Where it comes from:** the record each import already keeps of how it wrote a table (`import_item.columns`, [0063](0063-reimports.md)). Nothing new is stored, and it goes when the table is deleted for good.
- **How it is offered:** as the table's starting choice in the preview, not as a saved draft. So it is also what an import starts with when it says nothing of a table.

A table that an import adds to, rather than makes, is read as it was before, as it always has been.

## Alternatives considered

- **Keeping the finished import's choices and column names with its record:** a second copy of names that would have to be cleared when a page is deleted for good.
- **Keeping them on the device:** lost on another one, and nothing would check them.
- **Keeping the uploaded files, so the trial could be moved to the team:** files would stay on the server after the import ends, which the screen says they don't.

## Known limits

- An export given another name isn't known as the same one.
- An owner or admin who looks at another member's import before it starts sees what its tables start with, as they already see its report and tables.
- An import cancelled before it started leaves no record, so its choices are forgotten.
- Emptying the trash after taking a trial back forgets its choices too.
- A folder is remembered as pages even if it had too little in common to be offered as a database the last time.
