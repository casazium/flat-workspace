# 0168: Reading a workspace right after a big import

- Status: accepted
- Date: 2026-12-26
- Evidence: `apps/server/src/readable.test.ts`; the queries in `apps/server/src/agent/tools.ts`, `apps/server/src/search/route.ts` and `apps/server/src/exports/snapshot.ts`
- Changes: how the queries of [0163](0163-totals-from-chat.md) and [0073](0073-search.md) are put to Postgres, not what they answer

## Context

A test that adds up 20,000 rows ran out of its 5 seconds in CI, once. It wasn't the machine. Postgres plans a query by what it last counted in a table, and counts again a minute or so after a big change. Until then it takes thousands of new rows for a few. Comparing every row with every page the person may read then looks cheap, and isn't.

With 20,000 rows and 20,000 pages just added, on a Mac:

| | Before | After |
|---|---|---|
| Chat's totals | gave up at 5 s | 0.1 s |
| Chat's list of rows | 46 s | 0.2 s |
| Chat's list of the pages under one | 23 s | 0.1 s |
| Search | gave up at 2 s | under 0.1 s |
| An export's list of pages | 46 s | 0.4 s |

So for a minute or so after a big import, chat, connected tools, search and exports could fail or be very slow, and hold the database up meanwhile. With counts up to date, both versions take the same few dozen milliseconds.

## Decision

- **The readable pages carry what is asked of them** (title, kind, parent, order), so chat's tools and exports read those from there. They no longer join the list with the pages again. Each page is then found by its id, which is quick whatever Postgres believes. Who may read what is decided by the same `READABLE_PAGES_SQL` as before.
- **Search works out which pages match with nested loops turned off,** for that one statement in its own transaction, then reads the 50 or so it found. Matching has to join two long lists, so carrying columns doesn't help there. Both statements see the same moment.

Not chosen: running `ANALYZE` after imports, since other things add many rows too, and the gap before it would stay; counting more often, which only makes the gap shorter; and a longer limit in the test, which would hide it.

## Consequences

- The test switches Postgres's counting off after a small workspace and before a large one, so it meets the bad case each time rather than now and then. Its limit is 10 seconds: the old queries give up or take over 20 on a fast computer, and the new ones took up to 4.4 on a busy CI machine. It was 2.5 at first, which failed there once for the load alone.
- A new query over a workspace's readable pages should read from that list, not join it with `app.page`. The comment on `READABLE` says so.
- **Not covered:** a guest with thousands of pages shared with them one by one, soon after those shares are made. Finding what they may read is itself slow then (over 7 s for 20,000 shares), in the SQL all of this shares. A guest of one database of 20,000 rows is fine.
- A search's 2 seconds are for each statement, so a slow one can take up to 4.
- A guest's search looks at every workspace's databases: about 20 ms more where the server holds 600,000 pages.
- Search takes about 3 ms longer in a small workspace, for its second statement.
