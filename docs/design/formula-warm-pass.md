# Formula evaluator: warm-pass redesign

Status: **draft 2, after two independent reviews (Opus, Fable); for the product owner.** Follows M3a ([evaluator plan](formula-evaluator-plan.md), "Performance"). It changes no value, no cell's fuel, and no cost or place where one is charged. [Decision 0011](../decisions/0011-fuel-calibration.md) allows changes only to per-pass setup and the dirty check, which sit outside cell fuel.

## Goal

A warm pass should cost in proportion to the **properties an edit reaches**, not to the whole table, so that a view over 10,000 rows can take an edit, recompute, re-filter and re-sort within section 11's **200 ms** on the throttled phone profile (Chromium, 4× CPU throttling). Today's warm pass may already be close: PR 7 measured 138 ms median and 205 ms worst, but the view's share was never measured. So this design measures first, and builds the heavier part only if the numbers call for it.

## What a warm pass costs today

Measured in Node, unthrottled, on a 10,000-task workload with five formulas, a relation and a rollup over 100 projects (50,100 computed cells). A reviewer reran the same workload and got the same picture. Throttled times are about four times these.

| Pass | Median |
| --- | --- |
| Cold | 83 ms |
| Warm, nothing changed | 31 ms |
| Warm, one estimate edited | 29 ms |
| Warm, clock moved one minute | 53 ms |

A profile of the no-change pass shows where the time goes:

- **About 55% is the pull check.** Every reusable cell asks whether anything it reads changed, building a cell key for each read and each relation target and looking it up in the dirty sets.
- **About 33% is the pass loop.** It visits all 50,100 cells and writes each into a new map.
- **The rest is small.** Analysis, the reuse key, sorting row ids and copying the map cost a few milliseconds or less.
- **Clock moves are expensive.** Every cell that calls `TODAY` or `NOW`, or reads one, is recomputed when the one-minute clock bucket moves, although `TODAY` changes once a day.

## What review changed

Draft 1 replaced the pull check with push invalidation through reverse relation-edge indexes, with early cutoff, row events and schema shape signatures, all at once. Both reviews found that the direction is sound but that draft 1 had real gaps:

- **A false premise.** Today's evaluator already handles rows added and removed without a full pass: the read-set hash covers permissions only (`[principalId, role, sortedDatabaseIds, grantEpoch]`), and a test covers row changes. Draft 1 would have *added* a duty to report rows, making a missed report permanent.
- **Missed changes.** Dropping the schema from the reuse key would miss a rollup's aggregate or target changing (a rollup's signature doesn't include them), a property being deleted or restored (formulas' stored reads aren't in their dependencies), and option or title changes read from other databases. Push invalidation didn't cover a rollup that targets a relation, which reads titles two hops away.
- **Order and state.** "Pending cells first" broke the evaluation order, and the reverse indexes would be updated in place, so a pass that threw partway or a reused state would corrupt later results.
- **Scope.** Most of the cost is visiting clean cells, and a much simpler change removes most of that: skip whole properties whose inputs didn't change.

So draft 2 is staged. Stage A is small, keeps today's rules about which cells are recomputed, and is measured. Stage B, the full push design with every fix review asked for, is built only if stage A misses the target.

## Stage A: skip what didn't change

### A1. Measure first

A committed benchmark, `pnpm --filter @workspace/formula bench:warm`, runs on throttled Chromium with the workload above plus a hub case (a project title read by 1,000 tasks) and a `NOW` column. It records today's passes, and also what PR 10 left unmeasured: re-filtering and re-sorting a 10,000-row view with `prepareFilter` and `sortRows`, and reading 10,000 × 5 cells from the result. These numbers decide whether stage B is needed and whether views need `changed` (A5).

### A2. Reuse whole properties

Results are kept **per property**: one map of row id to cell per computed property. Before visiting a property's cells, the pass decides whether the **whole column is clean**. It is clean when all of these hold:

- its signature is unchanged;
- its database's row set is unchanged (`rowIds` is still read each pass; the sorted ids are reused when the array is identical or compares equal);
- no `dirty` entry names a property it reads on its own database (stored values or relation edges);
- no column it reads has a **fresh** cell this pass: one recomputed, newly given a static state, or left `calculating` (today's `freshCells`);
- for a relation it reads, no `dirty` entry and no fresh cell names that relation's target title; for a rollup, none names its relation, or its target property on the target database;
- it isn't volatile, or the clock change doesn't reach it (A3);
- no cell of it is `calculating` or missing from the previous pass.

A clean column is **shared by reference** with the previous result, without visiting its cells. Otherwise the column is copied and only its candidate cells are examined with **today's check**, so which cells are recomputed is exactly what it is today. For a column that reads only its own row (no relation, not a rollup), the candidates are just the rows named in `dirty` or fresh in the columns it reads. Other columns run today's pull check on every row. The check budget stays as it is, and is drawn only by columns that are checked.

So a pass with nothing changed visits no cells, and a one-cell edit visits only the edited row in each same-row column it reaches. A change to a relation column's inputs still costs that column's full check, as today. Stage B is what removes that.

**Correctness.** A column is shared only when today's check would find every one of its cells clean, so the recomputed set is unchanged. The one difference is the check budget: columns that are skipped no longer draw from it, so a later column that today would be left `calculating` by an exhausted budget may now be checked. That changes only which cells wait, never a value.

### A3. Clock changes by what a cell reads

Volatility splits in two:

- **Day-volatile:** a cell that calls `TODAY` (or reads such a cell) and nothing finer. It is recomputed only when the clock's **local date in the workspace zone differs** from the previous pass's. It compares for inequality rather than "later", because a zone transition at midnight can move the local date backwards.
- **Minute-volatile:** a cell that calls `NOW`, or reads such a cell. These are recomputed whenever the clock changes, as today.

A reused day-volatile cell equals its recomputation, because its value depends only on the local date and its fuel doesn't depend on the minute: the same zone lookups are charged. A test checks this within a day, across midnight, and across a transition at midnight.

### A4. Setup cached across passes

Parsing, analysis, the evaluation order, signatures, option-name maps and normalized literals are kept in the state:

- **By reference first.** When `schema`, `definitions` and `zone` are the same objects as last pass, the analysis is reused without comparing anything.
- **Otherwise structurally.** Each formula is re-parsed only when its definition's `rev`, `source`, `languageVersion` or `disabled` changed.

The schema snapshot **stays in the reuse key**. A schema edit, including a rename, is still a full pass. Making renames incremental needs the full shape rules in stage B.

### A5. A persistent result, and `changed`

- `result.cells` stays a `ReadonlyMap<CellKey, Cell>`, now backed by the per-property maps. Because clean columns are shared and changed ones copied, every earlier result stays valid and unchanged, and nothing in the state is updated in place. A pass that throws leaves the previous state intact.
- Iteration order is fixed: properties in UTF-16 id order, then rows in UTF-16 order. `size` is the sum of the columns'.
- An internal `(rowId, propertyId)` lookup avoids splitting `CellKey` strings inside the evaluator. The benchmark measures the cost of a `get` through the public map.
- The result gains `changed: readonly CellKey[]`: the cells whose `Cell` differs from the previous result's, including added and removed cells. It is cheap here, because only visited cells can differ. Views don't depend on it until A1's numbers show they need it.
- A custom map doesn't survive `postMessage`. If evaluation moves to a worker, `changed` and the changed cells are what cross.

## Stage B: push invalidation (only if A1 shows stage A misses)

Stage B would replace the remaining full-column checks of relation and rollup columns with reverse-edge push and early cutoff. It gets its own design pass and review, which must cover everything review found in draft 1:

- **Signatures.** A computed property's signature includes its full definition: the rollup's aggregate, relation and target included. The liveness of every property it reads must be part of its reads, so deletion and restore reach it.
- **Shape rules** for stored properties, applied to readers in every database: option changes, title changes, and type changes between stored and computed.
- **Two hops.** Rollups that target a relation read titles two hops away.
- **Order.** Pending cells are merged into the per-property buckets in Kahn order. Unreached cells pass `calculating` to their readers, with no cutoff. Static `calculating` cells aren't pending.
- **Persistence.** All of the state is persistent or single-use, and is committed only when a pass completes.
- **Rows.** Row additions mark the added row's incoming edges as well as its own cells, so restore and undo work. A cheap row-set check (count, or a version from the `RowSource`) falls back to a full pass on a mismatch.
- **Cutoff equality** is deep equality on Lists and error reasons, `Object.is` on numbers, and includes the date tag on Empty. Cutoff keeps the old cell.
- **Re-pinning.** The workload hash is re-pinned only with a diff showing that every cell outside `calculating` has the same value and fuel.

## The caller's contract

Stage A doesn't change it: `dirty` lists every changed stored value and relation edge list, rows are read through `rowIds`, and permission changes move the read-set hash. Two points are made explicit for the M2 sync work:

- **`dirty` entries are hints.** Listing more than changed is always safe, only slower. Duplicates and order don't matter.
- **Both sides of a relation.** A change to a two-way relation's join row must yield entries for both sides: (a, R) and (b, R's backlink).
- **A reference mirror.** M2 should ship one that applies sync changes and emits `dirty`. The differential test uses it, so a sync bug shows up as a test failure, not a stale value.

## What stays the same

- Every value and every cell's fuel, for cold and warm passes.
- The frozen cost table and where every charge happens.
- Evaluation order, state precedence, static states, the guest gate, and the check budget's rules.
- The rule that an incremental pass equals a full pass whenever neither reaches a budget.

The pinned workload hash is expected not to move: its budget-limited passes are limited by `passFuel`, not by the check budget. If it does move, it is re-pinned only with the diff required above.

## Tests

Each test file has positive, negative and edge-case suites.

- **Differential, the main proof.** It runs against today's evaluator first, then against stage A.
  - It uses a seeded random schema with chains, relations whose titles are formulas, rollups, rollups that target relations (including titles that are relations), self-relations, cycles and disabled formulas.
  - Each of hundreds of steps applies a mix of stored edits, edge changes on one or both sides, rows added, removed and restored, definitions changed or arriving before their property, rollup settings changed, properties deleted and restored, and clock moves within a minute, within a day, across midnight and across a transition.
  - After every step: the chained result equals a full pass; `changed` equals the actual difference; every earlier result is unchanged; and in budget-limited passes, every cell that isn't `calculating` equals the full pass.
  - It also reuses a state twice, and makes a pass throw partway through and then continues from the state before it.
- **Work.** A pass with nothing changed visits no cells. A one-cell edit visits only the cells in its reach. A clock move within a day recomputes no `TODAY` cell.
- **Mutants.** Each of these must fail the differential test:
  - a clean-column rule that ignores a relation's target title;
  - one that ignores a dependency column's recomputed cells;
  - one that ignores the row set;
  - treating a `NOW` cell as day-volatile;
  - comparing local dates with "later" instead of inequality;
  - writing to a shared column in place.
- **Engines.** The corpus and workload hash run on V8, JavaScriptCore and SpiderMonkey, as now.

## Build order

Each is a small pull request that leaves the repository buildable and tested.

1. **Benchmark and differential test**, against today's evaluator, with today's throttled numbers and the view measurement.
2. **Per-property results and `changed`.** Columns are still all visited, so nothing about recomputation changes yet.
3. **Clean-column skipping and same-row candidates** (A2).
4. **The clock split** (A3).
5. **Cached setup** (A4).
6. **Measurement.** If the 200 ms target is met with margin, stage B is not needed, and section 9a's flip limit is narrowed to tables whose relation columns change on every pass. Otherwise stage B goes to design review with the numbers.

## Known costs that stay

- **A `NOW` column** over 10,000 rows is recomputed every minute, about the cold cost of that column and its readers. `passFuel` spreads it over passes.
- **A rollup** recomputes over its whole relation when one target changes.
- **Until stage B, a relation or rollup column** whose inputs changed is checked in full.
- **A schema edit**, including a rename, is a full pass.

## Questions for the product owner

1. Build stage A first and decide on stage B from its measurements, as both reviews recommend?
2. Until stage B, a schema edit such as renaming a property costs a full pass, about 300 ms throttled on a 10,000-row table. Is that acceptable for now?
3. Is a `NOW()` column's per-minute recompute acceptable as a documented cost, spread by `passFuel`?
