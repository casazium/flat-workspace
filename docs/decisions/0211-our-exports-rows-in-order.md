# 0211: Rows from our own exports get ids in their order too

- Status: accepted
- Date: 2027-01-02
- Evidence: `apps/server/src/imports/ours.ts` (`newIdFor`, `rowPlaces`), `ours.test.ts`, `export.test.ts`; `apps/web/bench/import.bench.ts`
- Follows: [0210](0210-imported-rows-ids-in-order.md), which left this open

## Context

[0210](0210-imported-rows-ids-in-order.md) gave the rows of an imported table ids that sort as the rows do, as a new device takes those in much faster. Rows from a whole-workspace export of ours ([0119](0119-importing-exports.md)) kept a hash each, and their cells were written in the order of the ids they had in the archive, which is no order.

An export's rows are named all over: by relations, filters, links, comments and their own cells, often in a later batch than the one that wrote them. An import half written when the server is updated is planned again by the new server, which must give every row the id it already has.

## Decision

**A row gets the id an imported table's row gets** (`rowIdFor`), by its database in the archive and its place among that database's rows, by sort key and then by the id it had. Its cells are written in that order. Every reference to it goes through the one map that already gives new ids, so nothing else changes.

**The job says so.** Starting an import saves `rowsInOrder` with its choices. A job without it was started by an older server, and is planned with the ids it began with.

Pages, databases and everything else keep their ids.

## Result

`BENCH_RUNS=8 pnpm --filter @workspace/web bench:import` (the first run isn't counted), a workspace with a 10,000-row database whose ids are in no order, exported and imported into another; seven new devices each, medians:

| A new device opening the database | Before | After |
| --- | --- | --- |
| Imported from our export | 1.64 s | 1.25 s |

The import takes as long as it did.

## Consequences

- Workspaces imported before this keep their rows' ids, and their first sync.
- Putting an older server back while an export is being imported can stop that import: the older one doesn't know `rowsInOrder`, and would name rows by ids they don't have. The server refuses cells and links for those and the import fails, keeping what was written; starting it again makes a new copy. If only the views were left to write, it finishes, and filters that name a row no longer match it: the rows a filter names aren't checked.
- As in 0210, a row's id shows its place in the import. Who may read a row doesn't depend on its id.
