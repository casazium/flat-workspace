# 0153: A page renamed here keeps its name when its export is imported again

- Status: accepted
- Date: 2026-12-24
- Evidence: `apps/server/src/imports/` (`plan.ts`, `earlier.ts`, `write.ts`), `packages/db/migrations/0052_import_titles.sql`; tests in `plan.reimport.test.ts`, `reimports.test.ts` and `packages/db/src/import-titles.test.ts`
- Follows: [0063](0063-reimports.md), importing an export again
- Plan: [A guided import](../design/guided-import.md), part 5

## Context

0063 says an import never overwrites what someone changed here. Titles were missed. A page renamed here whose text nobody touched got its old name back when the export changed its text, because the only check on a title was whether the page's body had been replaced.

## Decision

- **Each page's title is recorded as the import wrote it.** The export's new title is written only when the page still has that one.
- **Renamed here, and not in the export:** the name is kept, and nothing is said, since nothing in the export was left out.
- **Renamed in both:** the name here is kept, and the result says so. The page's text is still updated.
- **Checked again just before writing,** as cells are, so a rename made while the import runs is kept too.
- **Pages imported before this have no recorded title.** If the page's name differs from the export's, we can't know who changed it, so it's kept and reported. The record then has the export's title, and later imports know.

## Consequences

- The first re-import after this can leave a name the export did change, and says so. That is easier to put right than a name that was lost.
- Rows of a table keep their names as before: they are matched by them.
