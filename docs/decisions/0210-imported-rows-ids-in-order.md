# 0210: Imported rows' ids sort in the rows' order

- Status: accepted
- Date: 2027-01-01
- Evidence: `apps/server/src/imports/plan.ts` (`rowIdFor`), `plan.test.ts`, `imports.test.ts`; `apps/web/bench/import.bench.ts`
- Follows: [0064](0064-fidelity-and-acceptance.md#timings), which left this open

## Context

A new device took about half as long again to open an imported database of 10,000 rows as the same rows written straight to Postgres, for the same operations and bytes. The same rows were timed with one thing changed at a time, each on seven new devices (Chromium, medians):

| Rows' ids | Written at once | Written in batches, as an import does |
| --- | --- | --- |
| Counting up | 1.28 s | 1.30 s |
| A hash each, as an import gave them | 1.57 s | 1.87 s |

The ids make the difference. A device keeps its rows in SQLite, whose indexes are sorted. Ids that come in order are added at the end, and hashes land all over, which is the likely reason; the timings show only that the ids make the difference. They were taken with a throwaway copy of the bench that wrote the same rows four ways; the bench in the repo compares an import with rows written straight.

## Decision

**A table's row gets an id that sorts as the row does:** `p`, 8 characters hashed from the job and the table, the row's place in six digits, and 8 more hashed from the job, the table and the place. It's as long as before (23 characters), still derived from nothing but the job, the table and the place, so an import that stops and resumes writes the same rows, and one row's id doesn't give away the next one's. The id does show the row's place in what was imported, and that two rows came from one table: a guest given one row of it can read both from its address. Who may read a row never depended on its id.

**Pages, databases, and rows made from a folder's pages keep their ids.** Links and parents in the same import name them, and an import half done when the server is updated must find them as they were. Nothing else in a plan names a table's rows.

## Result

`BENCH_RUNS=8 pnpm --filter @workspace/web bench:import` (the first run isn't counted), seven new devices each:

| A new device opening the 10,000-row database | Before | After |
| --- | --- | --- |
| Imported | 1.94 s | 1.25 s |
| The same rows written straight to Postgres | 1.28 s | 1.28 s |

The import takes as long as it did. The bench had stopped working when the import's screens changed (0198), as it isn't run in CI; it's mended, and a button it can't find now fails it in a minute.

## Consequences

- Databases imported before this keep their ids, and their first sync.
- Rows from our own workspace exports still got hashed ids here: relations between rows name them, so changing those needed care for imports under way. [0211](0211-our-exports-rows-in-order.md) does it.
- Rows people add one by one, or paste, have random ids, as before.
