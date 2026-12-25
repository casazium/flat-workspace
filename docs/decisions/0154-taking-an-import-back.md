# 0154: Taking an import back

- Status: accepted
- Date: 2026-12-25
- Evidence: `apps/server/src/imports/back.ts`, `packages/db/migrations/0053_taking_back.sql`, `apps/web/src/imports/`; tests in `back.test.ts`, `packages/db/src/taking-back.test.ts`, `ImportScreen.test.tsx` and `e2e/import.spec.ts`
- Follows: [0061](0061-import-jobs.md), import jobs, and [0063](0063-reimports.md), importing an export again
- Plan: [A guided import](../design/guided-import.md), part 4

## Context

A first import is rarely the last. Someone who chose the wrong place, or the wrong folder, had to find what it made and trash it page by page. The plan settled what should happen: what the import made goes to the trash, and anything changed here since stays.

What an import made wasn't recorded well enough to do that. The record kept for later imports holds a page's text and title, but not its place, icon or columns, and it moves on when a later import changes the page.

## Decision

- **Each page is recorded as the import wrote it,** in `import_made`, in the same transaction: a hash of its name, icon and place, with a row's cells or a table's columns, formulas and views; and its text. It's deleted with the import's record, 30 days after the import ends.
- **A page that differs from its record stays.** So does one that is shared, has a link or comments, or has a page added in it. A change that was undone doesn't count, nor does opening a page, or making it a favorite.
- **A table is one thing.** A change to any row, column or view keeps the whole table, as does a row added, trashed or deleted, or a link from another table.
- **What holds something that stays, stays.** A page that was moved or shared also keeps everything in it.
- **All at once or not at all.** The pages go to the trash in one transaction, with one time, as the person asking and with their access. They are looked at again inside it, once nobody else can change them, their words included; if anything changed since, it starts over, three times at most.
- **Importing the export again makes new pages** for what was taken back, unless it was restored from the trash. Another import can't start on pages that are being taken back.
- **Pages in the trash already** stay there with their own date, and are made anew too.
- **The import screen lists earlier imports** that can be taken back. It only showed the member's latest, so an owner couldn't reach another member's.

## What isn't offered

- An import that changed, or may have changed, what an earlier one made, or one a later import changed: undoing only the new part would leave the workspace as no one had seen it.
- A whole workspace's export, which keeps no record of what it made.
- Imports from before this change, or partly written before it, which have no such record.

## Consequences

- An import writes one more small row a page. A 5,000-page folder with a 20,000-row table is taken back in about 2 seconds, and 5,000 pages at the top level in about 11, on a laptop. Other changes in that workspace wait meanwhile.
- Changing how the hash is made would make earlier imports look changed, so their pages would stay. That is the safe way to be wrong.
- Files still count toward storage while their pages are in the trash, and the screen says so.
- Someone typing at the very moment can have words that haven't been saved yet. The page goes to the trash with them once they are, and comes back whole when it's restored.
