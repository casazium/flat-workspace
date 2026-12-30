# 0187: A save reads the pages it needs, not the whole workspace

- Status: accepted
- Date: 2026-12-29
- Amends: [0020](0020-upload-in-memory.md) (its points 1 and 3)
- Evidence: `apps/server/src/upload/part.test.ts`; `packages/access/src/pagemap.test.ts` and `view.test.ts`; the timings below
- Amended by: [0190](0190-changes-read-what-is-under-a-page.md) (2026-12-30): point 2, and point 3 on the pages under one
- Plan: [large-saves.md](../design/large-saves.md), approved 2026-12-29 with its recommended answers

## Context

Every save held its workspace's lock while it read all of the workspace's pages and rows, to decide what the writer may do. The larger the workspace, the slower each save, and the longer everyone else saving there waited.

## Decision

1. **A save reads the pages it names, those its stored rows name (a comment's page), and every page above one of them,** in one query. Permission on a page follows from those, the workspace's people, and its shares, which are still read whole. `part.ts` says which pages an upload names.
2. **This holds for the everyday saves:** titles, icons, order, cells, views, new pages, databases and rows, links between rows, comments, favorites, read-only links, and the workspace's name and links switch. An upload that also moves, trashes, restores, deletes or shares a page, or changes a member, a property or a formula, reads everything, as before. The pages under a page follow in the plan's second pull request.
3. **What was read is part of the copy, and it never answers for what wasn't.** A partial `PageMap` knows which ids were looked for. Asked for another, for all pages, for the pages under one or for those shared with someone, it throws `NotRead`. So do the maps made from it after any number of changes.
4. **Then the save starts again with everything read.** Before the first try it sets a savepoint; going back to it takes back rows and notices, and keeps the lock and the claimed operations. A mistake in what to read costs time, and never a wrong permission or a refused save. The log says when it happens, with the kinds of change and no names. No save people make does it today.
5. **A new row counts its database's rows in the database,** for the limit of 50,000, instead of reading them.
6. **An index on databases** (migration 0059), for the check of the workspace's formulas after a database is made or renamed, which looked for them among all pages.

## Measured

One Apple M4 Pro with local Postgres; 100 members, 20 guests, 200 shares, one change per save; median, before and after.

| Pages and rows | Title | New row | Database renamed | 20 people at once | Their wait |
| --- | --- | --- | --- | --- | --- |
| 100 | 4.0 → 4.3 ms | 3.8 → 3.9 ms | 4.6 → 4.6 ms | 298 → 282 saves/s | 65 → 71 ms |
| 1,000 | 4.8 → 4.5 ms | 4.6 → 4.5 ms | 5.6 → 5.2 ms | 235 → 262 saves/s | 84 → 75 ms |
| 10,000 | 15.5 → 5.9 ms | 16.1 → 6.7 ms | 17.1 → 6.8 ms | 64 → 190 saves/s | 310 → 104 ms |
| 50,000 | 61.6 → 4.7 ms | 67.6 → 8.6 ms | 65.5 → 6.0 ms | 16 → 299 saves/s | 1.2 s → 65 ms |
| 100,000 | 117.5 → 4.7 ms | 120.0 → 8.1 ms | 126.3 → 4.6 ms | 9 → 301 saves/s | 2.3 s → 66 ms |

In workspaces of 1,000 or fewer nothing changes that can be told from noise. New rows went into a database of 45,000 rows in the last two lines. A save made to start again took 109 ms at 100,000, about what every save took before.

## Alternatives

- **A list of what may be missing, checked by hand.** The danger is a rule that asks for a page nobody thought of; only the copy itself sees every question.
- **Refusing the save when something is missing.** A person would lose work over our mistake.
- **Keeping workspaces in memory between saves.** Every writer beside this endpoint, and every other server, would have to keep it right.
- **Checking permission in SQL.** Two definitions of the same rules, which 0020 set out to avoid.

## Consequences

- Saves in one workspace still take turns, for a few milliseconds each.
- A new kind of change that isn't named in `part.ts` is either read whole (if it is listed as reaching) or starts again, and says so in the log. `part.test.ts` fails when a kind it knows does the second.
- A rule in `packages/access` that comes to need more pages makes saves slow until `part.ts` names them. The same test shows it.
