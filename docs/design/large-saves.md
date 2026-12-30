# Plan: saves that stay fast in very large workspaces

Status: approved 2026-12-29 with the recommended answers. Both pull requests are built: [decision 0187](../decisions/0187-saves-read-only-what-they-need.md) and [decision 0190](../decisions/0190-changes-read-what-is-under-a-page.md), each with its timings.

## The problem

Every save locks its workspace and reads **all** of its pages and rows to decide what the writer may do ([decision 0020](../decisions/0020-upload-in-memory.md)). So changing one title costs more the larger the workspace is, and people saving at once wait for each other. Measured on one Apple M4 Pro with local Postgres, one title change per save:

| Pages and rows | One save, median | 20 people at once | Their wait, median |
| --- | --- | --- | --- |
| 100 | 4.6 ms | 311 saves/s | 63 ms |
| 1,000 | 4.9 ms | 209 saves/s | 89 ms |
| 10,000 | 19 ms | 60 saves/s | 0.4 s |
| 50,000 | 71 ms | 19 saves/s | 1.4 s |
| 100,000 | 139 ms | 12 saves/s | 2.8 s |

No partner is near 10,000 yet.

## The idea

Read only what the save is about. What someone may do with a page follows from that page, the pages above it, the people in the workspace, and shares. The rest of the workspace doesn't enter into it. In a workspace of 100,000, finding a page and those above it took 0.2–0.7 ms.

**The rules don't change,** and stay in `packages/access`. What changes is how the copy they read is kept in memory, so that it knows what it holds.

## The danger, and the guard

If a page the rules need is missing, a rule could answer wrongly: a shared page might look unshared, or two related databases might be split by a move because one looked deleted.

So a partial copy tells three things apart:

1. **read:** answered as today;
2. **looked for, and not in this workspace:** "not found", as today. A new page's own id is one of these;
3. **never looked for:** it stops, and never answers "none".

When it stops, the save starts again with everything read, as today. The same three hold for the pages under a page, and for every way the rules reach the data, not only the usual one. The record of what was read is part of the copy, so it lasts through all the changes of one save: today's code rebuilds its lookups after most changes, and a guard placed around them would be lost at the first.

**Starting again must leave nothing behind.** By then an earlier change of the same save may have written pages, and notices about them. So each save sets a savepoint before it reads, and goes back to it: Postgres takes back the rows and the notices, and keeps the lock. Everything in memory is made anew. The part that can run twice ends before the work that callers add to a save (imports' page texts), which can't be repeated. Decision 0020 says "no savepoints"; its amendment changes that.

It is designed so that a mistake in choosing what to read costs time, and never gives a wrong permission. The tests below are there to show it.

## What each change reads

| Change | Reads | Cost grows with |
| --- | --- | --- |
| Title, icon, order of a page or row | the page and those above it | depth |
| Cells, views | the database, the row, and those above them | depth |
| Links between rows | the same, and the other row with those above it | depth |
| New page | the parent and those above it | depth |
| New row | the same, and a count of the database's rows, for the 50,000 limit (2 ms at 50,000) | the database, slightly |
| Comments, favorites | the page and those above it, found through the comment | depth |
| Read-only links to pages | the same, and the workspace's links | links |
| Relation properties | both databases, and those above them | depth |
| Trash, restore, delete, share | the page, those above it, and everything under it | what is changed |
| Move | the same, the new parent and those above it; between sections, every related database too | what is moved |
| Workspace name, links switch, notifications | no pages | nothing |
| Someone's role, or removing them | **everything, as today** | the workspace |

The people, shares and links of the workspace are read whole, as now: they are few beside pages. Shares are found by their own workspace, which has an index, not through the pages.

**Properties, formulas, and new or renamed databases have a second cost.** Each checks every formula in the workspace again, and so looks for all its databases, going through all its pages (20 ms at 150,000). An index on databases alone makes that grow with the number of databases and formulas instead. Changing a property's type still converts every row that has a value for it.

## How it is proved

1. **The two ways agree.** A property test makes random workspaces and saves, runs each with everything read and with the partial copy, and compares every answer, every stored row (guests' rows, notifications and the record of past saves included) and every notice sent. The saves mix all the changes above, several in one, with ids that don't exist and pages of other workspaces.
2. **It fails if a save starts again that shouldn't.** Starting again always agrees with the full read, so without this the first test could pass and prove nothing.
3. **The guard works, also late in a save.** Tests hide a needed page after an earlier change, after rows and notices were written, and after more than 64 changes, where the code keeps its pages differently. Each checks that the save starts again and leaves the same rows and notices as today.
4. **The existing tests stay as they are,** the concurrent one included.
5. **The number of queries stays fixed,** for 1 change and for 200. (As built, a change that reaches the pages under one asks once more for each level of them: decision 0190.)
6. **The timings above, before and after,** with stated numbers of shares, guests and links; also a new row in a database of 50,000, a renamed database, and a save that starts again. The target at 100,000: one title or cell in under 10 ms, and 20 people at once no more than twice as slow as at 1,000.

## Pull requests

1. **The partial copy, its guard, the savepoint and the tests,** used for titles, cells, views, new pages and rows, links between rows, comments, favorites and read-only links; and the index on databases. This is nearly every save people make. Other changes read everything, as today.
2. **Trash, restore, delete, share, move and relation properties.** The trash's own screens (`trash/trash.ts`) read everything too, and can follow.

Each has an independent review of the permission side before it opens, and a decision record that amends 0020.

## What stays slow

- Saves in one workspace still take turns, as the lock that keeps permissions right requires. Turns become short; they don't disappear.
- Moving or sharing a page with 50,000 rows under it still reads 50,000 rows.
- Role changes, and imports that make thousands of pages, cost about what they do now.
- A save that starts again costs a little more than today's. The log says when it happens, with the kind of change and no names.

## Questions

1. **When in doubt, a slow save rather than a refused one?** *Recommended: yes.*
2. **Two pull requests, the everyday saves first?** *Recommended: yes.* The first carries most of the gain and the least risk.
3. **Leave role changes reading everything?** *Recommended: yes,* until someone has a workspace where it hurts.
