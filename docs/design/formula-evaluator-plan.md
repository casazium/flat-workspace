# M3a formula evaluator: build plan

Status: **approved by the product owner on 2026-11-23. PRs 1 to 7 are merged and PR 8 is in progress.** The behavior is defined by the approved [evaluator semantics](formula-semantics.md). If this plan and that design disagree, the design wins.

## Scope

M3a is the section 9a `evaluate` function for workspace members, fully local, with fixture zones and no server. It includes the `updateRequired` cell state and the row-only guest gate.

It excludes the write contract and guest sync scopes (M2/M3b), database guests (M3c), the "update required" view gate (M3d), and editor warnings (section 15), which need the editor.

## The ship gate

The product owner approved Unicode-3.0 data on 2026-11-23 ([decision 0010](../decisions/0010-unicode-data.md)), and PR 4 adds the pinned Unicode 18.0.0 tables. `evaluate` stays **unexported** from the package entry point until PR 10, and a test asserts this, so no app can call a partial evaluator.

## Pull requests

Each one leaves the repo buildable, tested and above the coverage thresholds.

| PR | Contents | Design sections | Main proof |
| --- | --- | --- | --- |
| 1 | Value and cell types, `canon`, `snap`, exact add and subtract, `fuel-costs.v1.json`, corpus expected values, pending-list harness | 1, 2, 11 | Exact-rational oracle; measured add cost |
| 2 | In-house `exp`, `ln`, `log10`, `pow`, double-double integer power | 2 | 1 ulp against a high-precision oracle; banned-API test |
| 3 | Arithmetic operators, conversions, math functions, rounding, `MOD` (`&` moves to PR 4) | 2, 4, 5 | Golden vectors for each rule |
| 4 | Pinned Unicode tables, `&` and the text functions, with the output cap | 3 | Official Unicode conformance; cap boundaries; size checked before allocation |
| 5 | Dates and zones, logic and information functions | 6 | Transition and calendar boundaries with fixture zones |
| 6 | Comparison, sort, group, filter, aggregates, rollups | 7, 8 | Ordering laws as property tests |
| 7 | `evaluate`: graph, cycles, depth, fuel, state precedence, dirty closure, guest gate | 9, 9a, 10, 11, 12 | Incremental result equals a full recompute; leak-surface diff |
| 8 | Fuel completeness: every kind of work charged by size; budget and zone validation | 9a, 11 | Work counters within a fixed multiple of fuel |
| 9 | Calibration and the frozen version 1 table | 9a, 11 | Measured costs; adversarial cells within 75 ms throttled |
| 10 | Public export, prepared readers and filters, demo script | 7, 14 | Exact export list; prepared filters agree with the reference; golden demo output |

## PRs 8 to 10 design

Draft 5, after four rounds of independent design review (Opus, Fable, a fresh Sonnet read, then its confirmation). Draft 1 tried to fix fuel by calibration alone. Review showed that several kinds of work grow faster than what is charged for them, so no cost constant can bound them; those need rule and code changes first. Later rounds settled the pass bounds, how dates and decimals are priced, and a calibration method that can pass its own checks. The work splits into three pull requests, each reviewed by more than one model:

| PR | Contents |
| --- | --- |
| 8 | **Fuel completeness:** every kind of work inside a cell is charged in proportion to its size, before it happens; the pass is bounded; budgets and zones are validated. Sections 9a (interface, pass bounds, equality rule) and 11 (charges) are amended. |
| 9 | **Calibration and freeze:** measured costs and budgets, decision record 0011, version 1 table frozen. The numbers in sections 9a and 11 are amended. |
| 10 | **Public export, prepared readers and filters, and the demo script.** |

### PR 8: fuel completeness

**Changes found while building and reviewing PR 8**, recorded here and in the semantics doc, which is authoritative:
- **Dirty check.** Building PR 8 first replaced the per-pass check budget with a per-cell cap, after a test showed late cells flipping between a value and `calculating`. Review then showed the cap was worse: clean cells over the cap were recomputed on every pass, and a few hundred large rollups starved every later cell. PR 8 keeps the **per-pass check budget** (item 11), with two fixes: a cell with no prior cell or a `calculating` one is dirty without a check, so waiting cells always progress; and a formula reading one property twice checks it once. The remaining limit, a table needing more than about 2 s of checks every pass, is documented and is removed by the warm-pass redesign.
- **Sizes are measured without walking text:** UTF-16 length, an upper bound on code points, and Lists paid in 1,024-item chunks. Review showed the first version walked a whole List's text before charging it.
- **Converted text counts formatted length** for `&`, the text functions, `DATEVALUE` and relation titles. `SEARCH` charges a non-text argument's converted size before converting it.
- **The meter counts only paid units**, so the work-counter test sees a charge that comes after its work.
- **`MEDIAN` pays for its sort** (n times the bit length of n), and pays `nonIntegerAdd` once, decided by the halves it adds.
- **Rollups don't stop flattening at the cap.** Every row is still charged as it's read, and an Error after the cap still wins over `list-limit`, as before.
- **Option names are mapped during per-pass setup**, not inside the first cell that reads them.
- **`resolveLocal` scans at most 38 intervals**, not 37.

**Rule.** Inside a cell, no work may grow faster than the fuel charged for it, and each charge comes before the work it pays for. Every charge names its kind, so the meter counts units per kind. Those counts are what calibration fits against, and what the work-counter test checks.

**Charges and code fixes:**

1. **The meter takes `charge(kind, units)`.** Generic charges no longer pass through `chargeSearch` with a division. A `searchCodePoint` cost other than 1 made units fractional and crashed the pass with `RangeError`. Tests run the meter with costs other than 1.
2. **Arguments pay for their size.** Every eager operator and function pays `listItem` per List item and text fuel on the text size of its arguments, before the call, on top of its own charge.
   - This covers `DATEVALUE` of a long List, math conversions of text, and the logic functions.
   - Lazy functions (`IF`, `CHOOSE`, `IFERROR`, `IFNA`) pass values through without walking them and pay nothing extra.
   - `&`, the text functions, comparison and `DB.HAS` already pay this way; their charges are folded into the rule.
3. **Exact decimal sums pay like `+`.**
   - `SUM` and `AVERAGE` pay `nonIntegerAdd` for each addition where the running total or the item isn't a safe integer, on top of `listItem`. After one decimal, every later addition takes the exact path, even for integer items.
   - `MEDIAN` pays it once, for its one addition, when either half it adds isn't a safe integer.
   - The charge is decided from the inputs before the addition, as the rule requires, not from which path `add` takes inside.
   - A 10,000-row `SUM` rollup over prices is an ordinary case.
4. **Dates pay `zoneLookup` when promoted or formatted.** Each Date promoted to compare with a DateTime pays one `zoneLookup`, and so does each DateTime formatted as text. This covers comparison, `MIN` and `MAX`, `DB.HAS`, date arithmetic, rollups, relation titles that are dates, and `&` or text functions over DateTimes. The charge goes through the date context, so every promotion and format site pays without a list of call sites. `createZoneContext` returns an unmetered context, which the exported view functions use. `evaluate` wraps it with a metering context for cells.
5. **`MOD`, `CEILING` and `FLOOR` gap steps get their own kind, `exponentStep`,** instead of being charged as `arithmetic`. Calibrating the maximum gap on `arithmetic` would raise the cost of every `+`.
6. **Relation reads and rollups charge as they go.** They charge each related row or title before reading it, not after reading them all:
   - relation reads pay `relationEdge` plus each title's size (`listItem` per item of a List title, and text fuel on its text);
   - rollups pay `rollupRow` per related row and `listItem` per item they flatten.
7. **Stored strings pay before they are decoded.** Date and select values pay text fuel on the raw string's size before regex decoding or option lookup, as text and URL values already do.
8. **`DB.HAS` folds `x` once,** not once per item. This is a code fix and leaves the charge unchanged.
9. **String literals are normalized once per pass,** when the tree is prepared, not on every evaluation.
10. **A per-cell base charge, `cell`, is a new kind.** Each evaluated cell pays it, and it appears in that cell's reported fuel. It covers the meter, the cell key, map writes and the cell's share of the row sort. Reused and static cells don't pay it.

**Pass bounds:**

11. **Order within a pass.** For each cell in evaluation order:
    1. A static cell (cycle, depth, disabled, update required, absent definition) is written first, whatever the budgets, because those states outrank `calculating`.
    2. A cell with no prior cell, or a `calculating` one, is dirty without a check. Otherwise, if the pass's **check budget** remains, the dirty check runs. A clean cell is reused. A dirty cell is evaluated if `passFuel` remains, and is otherwise `calculating`.
       - Each edge visit draws one `edgeCheck` from the check budget. `edgeCheck` is a new kind, charged only to the pass, never to a cell.
       - The check budget is the language's default `passFuel` divided by the `edgeCheck` cost, so PR 9's measurement of an edge visit (a cell key plus a lookup) bounds checking time. It doesn't shrink with a caller's smaller `passFuel`: review showed that let a small budget flip cells forever.
       - A cell with no relation reads draws nothing, and is checked even after the budget is spent; its check is a few lookups, bounded like per-pass setup.
    3. Once the check budget is spent, every remaining cell whose check would visit edges is `calculating`, and the next pass recomputes it.

    So the dirty check stays outside cell fuel, as section 9a requires for reused cells, but its total per pass is bounded. Clean cells keep being reused after `passFuel` runs out, for as long as the check budget lasts. Section 9a's rule becomes: an incremental pass equals a full pass whenever neither reaches either budget. The warm-pass redesign replaces this check.
12. **Overrun.** An aborted cell reports its total including the charge that crossed the limit, as section 9a says. But at most `cellFuel` of it is added to the pass total, since the crossing charge's work never ran. So a pass does at most `passFuel` plus one `cellFuel` of charged work, and section 9a says so.
13. **Per-pass setup is outside fuel.** This covers:
    - parsing;
    - the reuse key;
    - option names;
    - literal normalization;
    - sorting row ids, now once per database rather than once per property;
    - copying reused cells and writing static cells.

    It grows linearly with schema size and cell count, and the cold- and warm-pass time targets measure it. The warm-pass redesign caches it across passes.

**Validation:**

14. **Zones.**
    - `initialOffsetSec` and every offset must be whole seconds within ±18 hours, as `DATEVALUE` requires.
    - Transitions must be strictly increasing and at least one hour apart.
    - There may be at most 32,768 transitions. Explicit transitions through year 9999 for a daylight-saving zone come to about 16,000, and lookups are a binary search.
    - With one-hour spacing, `resolveLocal` scans at most 38 intervals within the 36-hour offset spread.
    - `createZoneContext` throws `RangeError` otherwise.
    - The system tzdata on the development machine was checked on 2026-11-24: offsets change at least 7 days apart and never exceed 15.9 hours. The server's zone export (M2) repeats the check against its own tzdata.
15. **Budgets.**
    - The public `evaluate` no longer takes `cellFuel`. It always uses `FUEL_V1.cellFuel`, because a different value changes results and results must match between clients.
    - `passFuel` is optional and defaults to `FUEL_V1.passFuel`. If given, it must be a positive safe integer, or `evaluate` throws `RangeError`. The reuse key uses the resolved value, so omitting it and passing the default give the same key.
    - Section 9a's interface is amended to `budgets?: { passFuel?: number }`.
    - Tests that exhaust fuel cheaply use an internal entry point that also takes `cellFuel`. It isn't exported from the package.
16. **Results are read-only.** `result.cells` and `state.cells` are typed `ReadonlyMap`. Copying on every pass would cost time in proportion to all cells, which the warm target can't afford. The warm-pass redesign revisits this with a persistent structure.

**Tests.** Each change gets positive, negative and edge-case tests:

- the meter with non-unit costs;
- `DATEVALUE` of a 10,000-item List;
- `MIN` and `MAX` over a long date List;
- `SUM` over 10,000 decimals, against the same over integers;
- `&` over a List of DateTimes;
- `MOD` at the maximum gap;
- relation titles that are long Lists;
- `MEDIAN` at the fuel-limited size;
- `DB.HAS` over long folded text;
- a 16,000-code-point combining literal over many rows, with a counter showing it is normalized once;
- an oversized stored date string;
- the `cell` charge: it is part of an evaluated cell's reported fuel, reused and static cells don't pay it, and a `cellFuel` below it aborts every cell;
- rejected budgets: zero, negative, `NaN`, `Infinity`, fractions, and `cellFuel` passed to the public `evaluate`;
- rejected zones:
  - an offset of exactly 18 hours accepted, and one second over rejected;
  - a bad `initialOffsetSec`;
  - exactly 32,768 transitions accepted, and 32,769 rejected;
  - spacing of exactly one hour accepted, and one hour minus 1 ms rejected;
  - transitions out of order;
- exact fuel boundaries:
  - a cell totalling exactly `cellFuel`, and `cellFuel` plus 1;
  - `passFuel` reached exactly;
  - a cell crossing `passFuel` partway;
  - the pass total gaining at most `cellFuel` from an abort;
- static cells written after the budgets are spent;
- the check budget running out, so later cells are `calculating` and the next pass recomputes them without a check;
- a check budget that covers the table, with wide relations read twice, reusing every clean cell;
- a rollup aborted by a small `cellFuel`, with the work counters showing it stopped reading related rows at the abort;
- a compile-time test that the returned maps are read-only.

**Generator table.** PR 8 defines the table of adversarial generators, and PR 9 consumes it for timing.
- It maps every charge kind, and every registry function and operator, to at least one generator, with an explicit list of exemptions.
- CI checks the table is complete.
- CI also checks that every kind the meter is charged with is a key of the cost table, so a typo can't charge `undefined`.

**Work-counter test.** This is a deterministic CI gate that can fail. Internal counters record work done inside cells:

- code points normalized, folded or converted to text;
- list items visited;
- edges visited;
- BigInt digit operations;
- zone lookups.

Over an adversarial generator for every charge kind and every registry function and operator, each counter must stay within a fixed multiple of the units charged for the matching kind. Comparing to units rather than fuel means PR 9's new costs don't break the test.

Counting the claimed size of each call can't catch work that grows faster than its input. So a few inner loops get their own counters:

- sort comparisons in `MEDIAN` and `sortRows`;
- intervals scanned in `resolveLocal`;
- multiplications in `powerOfTen`.

Each must stay within its known bound: one per charged unit for the sort (MEDIAN pays n log n up front), 38 per lookup, and the exponent for `powerOfTen`. Counters are module-level integers, so production overhead is negligible. The dirty check and per-pass setup aren't counted, since they sit outside cell fuel.

**Pins.** The workload hash and every pinned fuel number change in PR 8 and again in PR 9.

### PR 9: calibration and freeze

1. **Generators.** Each generator is a formula with stored data, run end to end through `evaluate`.
   - They come from PR 8's generator table, extended with timing sizes.
   - Together they cover the worst known inputs:
     - non-Latin, combining-heavy and Hangul text;
     - anagram-dense text that never matches, for `SEARCH`;
     - the maximum exponent gap for `nonIntegerAdd` and `exponentStep`;
     - `SUM` of decimals;
     - Date against DateTime comparison, and `MIN` and `MAX` over dates;
     - `MEDIAN` at the fuel-limited size;
     - relation titles that are dates;
     - a zone at the transition cap with one-hour spacing.
   - Row counts vary, so `cell` can be told apart from the fixed cost of a pass.
2. **An upper bound, in nanoseconds.** For each engine, find a nanosecond cost per kind such that predicted time is at least measured time for every generator, at the least total cost. This is a small linear program over the meter's per-kind unit counts.
   - The derivation fails if the unit counts across generators don't separate every kind (a rank check).
   - It also fails if, for any kind, that kind's own adversarial generator is predicted at more than 3 times its measured time, which means the fit is loose for that kind. `node`, `propertyRead` and `cell` have no isolating generator, so they are exempt from this check and fitted only through the linear program.
   - Generators for other kinds may be over-predicted. For example, Latin text is priced at Hangul's rate, about 10 times its real cost. That is recorded, not rejected.
3. **Samples.**
   - Each sample runs for at least 100 ms, so coarse browser timers don't matter.
   - Record p50, p95 and the maximum, and fit on p95.
   - Record a cold first run in a fresh page; it feeds the cold-pass check.
   - Engines: Chromium throttled 4× (the absolute reference), and unthrottled Chromium and WebKit, the engines behind Android Chrome and iOS Safari. Firefox and Node are recorded too. Either one being more than twice as slow on a kind is flagged, but doesn't set the table.
4. **Derivation.**
   - In each reference engine, `ratio(kind) = ns(kind) / ns(listItem)`, where `listItem` has its own isolating generator.
   - `cost(kind) = max(1, ceil(highest ratio across reference engines))`.
   - T is the largest, over kinds, of throttled-Chromium `ns(kind) / cost(kind)`.
   - `cellFuel = floor(50 ms / T)` and `passFuel = floor(2 s / T)`.
5. **Acceptance.**
   - **Adversarial:** for every kind, the worst known formula, or one that exhausts `cellFuel` where that is reachable, finishes within 75 ms at p95 on the throttled profile.
   - **Realistic:** each of these finishes within one quarter of `cellFuel`:
     - every corpus formula;
     - cap-length text functions three deep;
     - `SEARCH` in cap-length text;
     - 10,000-row `SUM` (over decimals), `MEDIAN` and `showAll` rollups.

     Cells built to abort or cut a pass are excluded.
   - **Passes:** the 10,000-row, many-property workload completes without reaching `passFuel`, and its cold first run meets 2 s on the throttled profile.

   If these can't all hold, the conflict goes to the product owner.
6. **Recorded with the measurements:**
   - CPU model, OS, power and thermal state, and other load;
   - browser, Node and Playwright versions, and the throttle rate;
   - the commit, and the Unicode and tzdata versions;
   - every raw sample.

   The measurements are committed as `fixtures/fuel-calibration.json`, and the decisions go in decision record 0011. A product-owner override is a recorded input to the derivation, never a hand edit.
7. **Tests.**
   - **Positive:** the derivation on synthetic measurements gives the expected table and budgets; every generator's unit counts are pinned; the committed measurements reproduce the committed table, until the freeze.
   - **Negative:** the derivation rejects:
     - a missing kind;
     - a timing that is zero, negative or `NaN`;
     - an unknown engine;
     - kinds that can't be separated;
     - a loose fit;
     - a table edited by hand.
   - **Edge cases:**
     - a ratio exactly on a whole number;
     - a kind slowest on the non-throttled engine;
     - an override input;
     - a kind at its floor of 1;
     - an incomplete generator table.
8. **Freeze.**
   - Sections 9a and 11 get the measured numbers, replacing 1,000,000 and 200,000,000.
   - Version 1's table is final. After that, changing a cost, or changing where costs are charged, needs a new language version.
   - A CI test pins the table's hash, and the derivation check is retired.
   - The workload hash freezes where charges happen.
   - The warm-pass redesign may change only per-pass setup and the dirty check, which sit outside cell fuel, never where cell charges happen.

**Code.** The generators, the timing loop and the derivation are pure, tested functions in `packages/formula/src/bench/`, with a `bin.ts` for Node, following the repo's `bench:yjs` precedent. The browser runner is `spikes/editor-bench/scripts/fuel-calibration.ts`, which serves the sources the way the engine spec does. Timing is never a CI gate, and timing runs are coordinated with other sessions on this machine.

### PR 10: public export, prepared readers and filters, and demo

**Prepared readers.** `readStored` moves out of `evaluate` into its own module. `prepareStoredReader(property)` builds the option-name map and anything else per-property once, and returns `(raw) => Value`. Both `evaluate` and views use it, so they read stored values identically.

**Prepared filters.** `prepareFilter(filter, property, context)` takes the schema's `View` filter (`propertyId`, `operator`, `value`) and does the per-filter work once:

- it decodes the value;
- it folds the text;
- for formula and rollup properties, it prepares both the text and the date reading;
- for `contains`, it prepares the needle once, so `search` doesn't rebuild its decomposition on every call.

It returns `(cell: FilterCell) => FilterResult`, with the same results as section 7. View filters are unmetered and must fit the 200 ms warm target.

`filterMatches` stays as the reference implementation, and a property test checks the two agree. The test generates:

- combining marks, Hangul and case-folding text;
- Date against DateTime ties;
- Error, blank and List cells;
- every operator crossed with every property type.

**Export.** `@workspace/formula` adds exactly:

- **Functions:**
  - `evaluate` and `cellKey`;
  - `createZoneContext`;
  - `sortRows`, `groupRows` and `prepareFilter`;
  - `displayValue(value, zone)`, for display and group labels, renamed from the internal `toText` so it isn't confused with `displayText` and `toDisplay`;
  - `cellValue(cell)`, which turns a `Cell` into a `Value` or reports its non-value state, so a view can show "calculating" or "update required" as a whole;
  - `prepareStoredReader(property)`;
  - `filterCellOf(property, raw)`, which builds the `FilterCell` filters need: option ids for select, item ids for multi-select, person and relation.
- **Types:**
  - `EvaluateInput`, `EvaluationResult`, `EvaluationState`;
  - `RowSource`, `SchemaSnapshot`, `StoredValue`, `CellKey`, `Cell`, `Value`, `ReasonCode`;
  - `ZoneData`, `ZoneContext`, `DateContext`;
  - `SortRow`, `Group`;
  - `FilterCell`, `FilterResult`, `PreparedFilter`.

`FormulaDefinition`, `Property`, `View` and the property id type come from `@workspace/schema`.

Not exported:

- the cost table and `cellFuel`, since `evaluate` applies them itself;
- `compareValues`, which is the `=` operator, not a view ordering;
- a runtime list of reason codes; the `ReasonCode` type is enough.

Sorting and grouping by a relation property is out of scope for M3a. Filters on relations use item ids.

A test asserts the entry point's runtime exports equal this exact list. A compile-only test imports every exported type. Number rules, function tables, Unicode, fuel meters, work counters, the internal evaluation entry point and the test helpers stay internal.

**Demo.**

- `src/demo.ts` is pure: it returns lines. A small `bin.ts` prints them, run with `pnpm --filter @workspace/formula demo`. It imports only `./index.ts`, the package entry point.
- It builds a project tracker (people, tasks, projects) and shows:
  - writing a formula with names, using `toStored`;
  - a full pass, including a rollup and a DateTime in a zone;
  - an edit, with an incremental pass that equals a full recompute;
  - a view filtered, sorted and grouped by formula values;
  - a view over an uncomputed cell showing "calculating" as a whole;
  - an Error passed to a reader and caught by `IFERROR`;
  - one table of the non-value states: cycle, disabled, absent definition, newer version, a fuel abort (repeated cap-length `&`, sized to exhaust the frozen `cellFuel`), and a row-only guest's "not available".
- **Test.**
  - The output matches a committed golden file.
  - Each state appears where expected.
  - Running twice in one process gives the same lines.
  - The source's resolved imports are only the entry point.
  - A broken formula in the demo data shows `#NAME?` rather than crashing.
- `docs/demos/m3a-formula-evaluator.md` walks through it.

## Testing

- Every test file has positive, negative and edge-case suites, with the enforced coverage thresholds.
- **Corpus:** PR 1 adds an expected result for all 60 formulas, derived from the design by hand and not from the evaluator's output. A formula on the pending list must not pass yet, so a stale entry fails the build.
- **Oracles** are written separately from the code they check, so a shared mistake can't pass both.
- **Engines:** golden vectors run on V8, JavaScriptCore and SpiderMonkey through Playwright, with no new package. CI installs Chromium and WebKit today, so PR 1 adds Firefox to that install step. They compare values and fuel.
- **Mutation:** each numeric and ordering rule gets a mutant test like the parser's, proving the suite can fail.
- **Fuel:** only `SEARCH` charges inside its function so far. PR 7 charges text by argument and result length, and `MOD`, `CEILING` and `FLOOR` by exponent gap. PR 8 charges every remaining kind of work by size, and PR 9 calibrates the table against measured time. It freezes before any formula can be saved.
- **Performance:** PR 7 measured the 10,000-row passes on the throttled profile: cold 265 ms, warm 138 ms median and 205 ms worst. The warm pass needs a redesign, so its cost follows the edit rather than the table size. That comes after PR 10, with its own design review. Timing runs are coordinated with other sessions on this machine.

## Review

- PRs 1, 2 and 7 to 10 each get independent review by more than one model, because mistakes there are hardest to find later.
- Every review compares the code against the design text. This is also the first independent check of the draft 5 wording. A wording fault goes back into the design before the code changes.

## Done when

- All 60 corpus formulas and all 80 functions pass, with an empty pending list.
- `pnpm test`, `test-policy`, `boundaries`, `typecheck`, `license-audit` and `clean-room` pass in CI.
- The section 11 targets are met, or the measured gap is brought to the product owner.
- A short demo script exists and decision records are current.
