# 0164: Pages in the trash can be deleted for good

- Status: accepted
- Date: 2026-12-26
- Plan: [deleting pages in the trash for good](../design/delete-for-good.md), part 2, approved 2026-12-25
- Evidence: `apps/server/src/trash`, `apps/web/src/workspace/DeleteForGood.tsx`, `TrashScreen.tsx`, migration `0057_delete_for_good.sql`, `apps/web/e2e/delete-for-good.spec.ts`
- Changes: [0131](0131-comments-trash-words-titles.md), the trash as a screen

## Context

The trash could only be added to. The server could delete a page for good, but no screen offered it, so a workspace couldn't get its space back, or be sure something private was gone.

## Decision

**The Trash screen has Delete for good on each line, and Empty trash.** Owners and admins can delete the workspace's pages, everyone their own Private ones, which are listed apart with a button of their own. Lines count everything inside a page, by kind, and not only what went to the trash with it.

**Two routes, not the device's queue.** `POST /api/trash/look` says what would go and gives a mark: a hash of the pages and when each went to the trash. `POST /api/trash/delete` takes a page and its mark. It runs the upload's own change, with its lock, checks and notices, and first compares the mark under that lock. A mark that no longer fits is refused, and the dialog shows the new counts.

**The upload endpoint refuses to delete a page,** a guest's row for one included. A queue can hold a change for weeks, and would delete a page restored and worked on since. No version of the app sent one.

**A device sends its own changes first.** A page moved out of another offline would otherwise go with it, as the server wouldn't know. The button waits for the queue to empty, and the queue is looked at again when it's pressed.

**Emptying takes the lines that were counted, one by one,** each in a transaction of its own, after the word "empty" is typed. One that changed is skipped and named. Leaving the screen stops it between two.

**Words written offline in a page that's gone are accounted for.** Before a device deletes its copy of a page with words the server never had, it lists the page under "Couldn't save", by name. The words can't be saved or shown. It can't tell a page in the trash or deleted from one the person lost access to, so it says it's one of these. That holds too when the page is open and the page service closes it first.

**A record** in `app.page_deletion`: who, which page id, how many pages, when. Kept 90 days, without a title.

**An import's record** no longer names a page deleted for good among what it made. And once an import has ended, it drops what it read before it started: each table's name, columns and a few cells, which nothing used any more. The migration does the same for past ones. What it lists as left out, by file name, stays with the record for its 30 days.

**An answer of "none"** means the page had gone, or the person can no longer open it. The server doesn't say which, since that would tell them it's there, and the screen says both.

**Formula results** are looked at again when a database is deleted, or changes section, with a page it's in. Before, that happened only when the database itself was the page changed.

## Measured

On a laptop, a table with 50,000 rows, each linked from a row in another table of 50,000 that stays:

| | Time |
| --- | --- |
| Looking | 0.2 s |
| Deleting it, with the workspace's other changes waiting | 3.1 s |

With 5,000 rows in each table, deleting took 0.3 s. Without the new index on links' `from_row` it took 0.9 s, and without the one on pages' `parent_id`, 1.3 s. Both grow with the square of the size.

The index on `parent_id` holds the page's `id` too. On the parent alone, it made writing 20,000 rows' values take 14 s in place of 1 s: a trigger looks each row up by its id and its parent, and until Postgres next counted the table it chose the new index over the primary key, and read every row of the table each time. A test for chat's totals found it, and `packages/db/src/page-deletion.test.ts` now counts what is read.

## Consequences

- Nothing in the trash expires by itself.
- A page shared with so many guests that more than 20,000 of their rows would change can't be deleted until it's restored and no longer shared. The refusal says so.
- An old tab's trash has no such button, and goes on working.
- Importing the same folder again makes a deleted page again, since the record of the first goes with it.
- The migration builds three indexes, and changes to pages, links and imports wait while it does.
- The version before this one won't start on a database with this migration, as with any other. Going back means restoring a backup.
- Emptying a trash of many lines in a big workspace takes a while: each line is a change of its own, which reads the workspace's pages again (0.2 s for 50,000). Other people's changes get in between, and Stop ends it.
