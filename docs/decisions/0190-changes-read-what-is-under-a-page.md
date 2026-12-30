# 0190: Trashing, moving and sharing read what is under a page, not the whole workspace

- Status: accepted
- Date: 2026-12-30
- Amends: [0187](0187-saves-read-only-what-they-need.md) (its points 2 and 3) and [0020](0020-upload-in-memory.md) (its points 1 and 3)
- Evidence: `apps/server/src/upload/part.test.ts`; `packages/access/src/pagemap.test.ts` and `view.test.ts`; the timings below
- Plan: [large-saves.md](../design/large-saves.md), approved 2026-12-29 with its recommended answers

## Context

Since decision 0187 the everyday saves read only the pages they name and those above them. Saves that trash, restore, delete, move or share a page, or change a property or a formula, still read the whole workspace, and made everyone else saving there wait while they did.

## Decision

1. **Trashing, restoring, deleting, moving and sharing a page also read everything under it.** That is what they change. A move reads its new parent, and the pages above that one, too.
2. **A move between sections reads the databases that relations join to one that moves,** from either side, because it is refused when it would split them. Deleted relations are read too, as one that still has links, or a view filtering by it, refuses the move as well.
3. **A property reads its database and the one its relation points at; a formula, its database.**
4. **The copy knows whose pages under it were all read.** Asked for those under any other page, it throws `NotRead`, and the save starts again with everything, as in 0187. What it answers comes from the pages it holds as they are now, so it stays right after pages are made, moved and deleted in the same save. A page that doesn't exist has none under it.
5. **Pages under one are read a level at a time,** one query for each level, and past 200 levels the save reads everything. In one recursive query, Postgres planned for as many pages under each page as the largest table has rows. It read the whole workspace for a page of 20, and took 29 s for a table of 45,000 rows.
6. **A row deleted for good stops counting** toward its database's limit within the same save, as when everything is read.
7. **Deleting from the trash reads the same way.** What it checks first under the locks may now run twice, so it only looks.
8. **Changing someone's role, or removing them, still reads everything.** It reaches every page shared with them.

## Measured

One Apple M4 Pro with local Postgres; 100 members, 20 guests, 200 shares, one change per save; median, before and after.

| Change | 1,000 pages and rows | 100,000 pages and rows |
| --- | --- | --- |
| Trash or restore a row | 6.4 → 4.6 ms | 121 → 4.8 ms |
| Trash or restore a page with 20 under it, 20 guests | 19 → 20 ms | 137 → 19 ms |
| Move a page with 20 under it | 11 → 7.9 ms | 134 → 8.2 ms |
| Share a page with 20 under it | 8.8 → 8.2 ms | 124 → 9.1 ms |
| Into or out of Private, with two related tables | 7.6 → 6.8 ms | 127 → 6.4 ms |
| Add a relation | 7.0 → 5.5 ms | 120 → 5.7 ms |
| Delete a row for good | 12 → 9.8 ms | 247 → 8.4 ms |
| Trash or restore a table of 5,000 rows | | 288 → 191 ms |
| Trash or restore a table of 45,000 rows | | 1.75 → 1.70 s |
| 20 people trashing rows at once | 174 → 230 saves/s | 8 → 255 saves/s |

"Delete a row for good" is timed with the trashing before it. A table's own size still counts: every row of it is written.

## Alternatives

- **One recursive query** (point 5), or turning off some of Postgres's ways of planning around it. The first is slow and the second has to be undone after every read. The number of levels is small in real workspaces.
- **Storing each page's path,** so that everything under one is found by its beginning. Moving a page would write every row under it, and a second copy of the tree would have to be kept right.

## Consequences

- The number of queries grows with how deep the pages under the changed one go, though not with how many changes a save holds.
- Pages can sit inside a table's row. An early version left those out and said it had read everything, which the guard can't notice; the random comparison did. Anything that comes to put pages somewhere new must keep to `parent_id`.
- The trash's own screens still read the whole workspace, without a lock.
