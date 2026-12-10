# M3a formula evaluator: build plan

Status: **approved by the product owner on 2026-11-23. PRs 1 to 9 are merged and PR 10 is in review.** The behavior is defined by the approved [evaluator semantics](formula-semantics.md). If this plan and that design disagree, the design wins.

## Scope

M3a is the section 9a `evaluate` function for workspace members, fully local, with fixture zones and no server. It includes the `updateRequired` cell state and the row-only guest gate.

It excludes the write contract and guest sync scopes (M2/M3b), database guests (M3c), the "update required" view gate (M3d), and editor warnings (section 15), which need the editor.

## The ship gate

The product owner approved Unicode-3.0 data on 2026-11-23 ([decision 0010](../decisions/0010-unicode-data.md)), and PR 4 adds the pinned Unicode 18.0.0 tables. `evaluate` stayed **unexported** from the package entry point until PR 10, and a test asserted this, so no app could call a partial evaluator. PR 10 exports it with an exact list that a test checks.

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
| 9 | Calibration and the frozen version 1 table | 9a, 11 | Measured costs; adversarial cells within 150 ms throttled |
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

**What was built** ([decision 0011](../decisions/0011-fuel-calibration.md) records the outcome). Steps 2 to 4 below were the plan; building showed whole-cell timings can't be split reliably into per-kind prices, because work kinds come bundled in fixed ratios. Four fits were tried (the least-cost linear program, least squares, and two isolation-first variants), and each misattributed some kind's time to another. The product owner approved replacing them with **measurement pairs**: for each kind, formulas that differ only in that kind's units, run through the real evaluator; a test proves every pair isolates its kind. The derivation (step 4's ratios, ceiling, T and budgets) and the acceptance checks are as planned. The first derivation broke the realistic check; the product owner then chose:

- text priced by content: plain text below U+0300 and a `complexTextPer16` surcharge on NFC's slow path;
- MEDIAN's sort charge cut to one list item per 4 bits of n, per value;
- a 100 ms cell target.

The 10,000-row decimal SUM and `showAll` rollups use 28% of `cellFuel`, just over the planned quarter, as projected and accepted.

**Revision after review (2026-11-25).** Three independent reviews of the first freeze found that the table derived correctly, but that the charges and the calibration around it had gaps:

- the complex-text surcharge followed how many times the code happened to normalize (`T` once, `LEN` twice, `UPPER` three times), through a module-level hook, so a refactor could move where a formula stops;
- `SEARCH`'s sliding window wasn't charged, so a no-match search on plain text ran about 1.8× past its fuel;
- complex text was timed on one shape, while scrambled combining marks and deep decompositions run about 1.6× slower;
- every unit at or above U+0300 paid Hangul's rate, so a 10,000-row `showAll` over Hangul titles used 94% of `cellFuel` and a 10,000-row Hangul workspace overran `passFuel`;
- MEDIAN's sort was priced at one size and order, and its charge shared `listItem`, the anchor;
- the reproduction test trusted stored units and differences, one pair's units were cut short by the new `cellFuel`, and a missing pair or engine went unnoticed.

The product owner approved this revision, which is remeasured from scratch:

1. **Normalization points, not normalization calls.** Every Text value inside evaluation is NFC, so text is normalized only where text enters or is made:
   - a literal, at setup;
   - a stored text, URL or person name, when read;
   - text a function or `&` produces, and a List joined into text;
   - a fold key, once per text compared or matched.

   `nfc(text, charge?)` takes the cell's charge explicitly; there is no module state. Redundant calls go: a text argument is already NFC, and `foldKey` normalizes once, after folding. The semantics doc lists these points as the rule, and a unit test pins each function's complex-text units.
2. **An NFC quick check decides what is complex.** Text is complex when it fails the Unicode quick check: a code point whose NFC quick-check value is No or Maybe, or combining classes out of order. The flags are derived from the pinned decomposition, exclusion and combining-class tables, into a 64 KB table for the BMP and a set above it. Precomposed Hangul, Cyrillic, Greek, CJK and emoji pass, and take no slow path. Complex text pays `complexTextPer16` per started block of 16 UTF-16 units, at a normalization point, before the slow path runs. A test checks every code point alone, and every quick-check-passing BMP code point followed by each Maybe or combining code point, and proves text that passes is unchanged by NFC.
3. **`SEARCH` pays for its walk.** A new kind, `searchStep`, charges one unit per code point of the folded decompositions the window passes over (Latin one per character, Hangul syllables two or three, U+1F82 four), for chunks of 1,024 characters before each chunk is walked. `searchCodePoint` still pays for each candidate's comparison.
4. **Sorting has its own kind.** `sortStep` replaces the list items MEDIAN charged for its sort, still `n × ⌈bits(n)/4⌉`. It is priced on shuffled values at n = 4,095 (the least generous ratio of charge to comparisons) and n = 10,000. `listItem`, the anchor, no longer depends on a sort.
5. **Every text shape is measured.** `textPer16CodePoints` is the worst of plain Latin and quick-check-passing shapes: Hangul syllables, Cyrillic, CJK and emoji. `complexTextPer16` is the worst of the following shapes:
   - decomposed jamo;
   - a base with one mark;
   - scrambled marks;
   - deep decompositions in decomposed form;
   - singletons and excluded composites.

   `searchStep` is priced on no-match searches over Latin, syllables and marks. Every one of these shapes also joins the acceptance run, as generators and as exhaust formulas.
6. **The calibration checks itself.**
   - Micro runs and unit counts use unlimited fuel, and a pair whose cell aborts is refused.
   - The reproduction test recomputes every pair's units and `checked` count at its measured size and compares them with the fixture.
   - It recomputes every difference from the raw samples.
   - It requires every pair exactly once in each reference engine and in throttled Chromium.
   - Differences are no longer clamped at zero.
   - The acceptance run's per-cell times are committed in `fixtures/fuel-acceptance.json`, and a test checks they cover every generator and exhaust formula, all within 150 ms.
   - The timing loops are tested with a fake clock.
7. **Realistic checks include non-Latin text.** These each stay within a quarter of `cellFuel`:
   - `showAll` over 10,000 Hangul-syllable or Cyrillic titles;
   - text functions three deep on cap-length syllables.

   A 10,000-row Hangul workspace pass completes inside `passFuel`. Combining-heavy text is recorded, not held to a quarter.
8. **Docs say what is guaranteed.**
   - The guarantee is 150 ms per cell, and the 100 ms target is what sets the budget.
   - T is the slowest kind per unit of cost, whichever kind that is (at the first freeze `zoneLookup`, and after the second revision `listItem`, both about 0.46 µs).
   - Text blocks count UTF-16 units.

Two design reviews, one per model, added the following:

- **Surrogates.** The quick check decodes surrogate pairs and looks up code points above the BMP, both their flags and their combining class. A lone surrogate fails the check, so NFC still replaces it with U+FFFD.
- **The charge is a required argument.** `nfc` and `foldKey` take it as a required argument. Setup and views pass an explicit `UNCHARGED`, so a site inside a cell can't run for free by omission. Select option names are a fifth normalization point, at setup.
- **`foldKey` needs NFC input.** It folds and then normalizes once. View filters normalize their decoded filter value at the boundary, because without that "ᾳ" and its decomposed form would stop matching.
- **The quick-check test isn't circular.**
  - Every second element in the composition table, and all L×V and LV×T jamo pairs, is flagged Maybe.
  - Every single code point is unchanged by NFC exactly when it passes alone.
  - Every passing base, including those above the BMP, is followed by each passing mark in combining-class order.
  - Seeded random strings over the passing alphabet pass.
- **The work bounds watch the new kinds.** `WORK` gains `searchSteps` and `complexUnits` counters, checked against `searchStep` and `complexTextPer16` units. The sort bound moves to `sortStep`.
- **`searchStep` follows the leading pointer.** Chunks are counted on `end` from `start`. Each chunk charges min(1,024, remaining) before `end` crosses into it, and an early match keeps its chunk. Candidate fold keys pass the charge through. It is also priced on deep four-part decompositions and on all-distinct code points, the largest balance map.
- **`sortStep` is priced at every hard size.**
  - The least generous ratio recurs at n = 2^(4k)−1.
  - MEDIAN flattens several Lists past 10,000, up to the largest n `cellFuel` allows.
  - So it is priced at 4,095, at 10,000, and at that largest n, on seeded-shuffled decimals.
  - The largest n is also an exhaust formula.
- **Reordering is priced at its worst.** It sorts each run of marks, so "scrambled marks" is one run at the cap length.
- **Pricing can't hide a bad pair.**
  - Each surcharge pair's baseline carries the same text in the same shape, so the text delta is zero.
  - No clamp is applied at the sample level or the price level.
  - A pair whose price isn't positive is refused, and the cost floor of 1 applies only after that.
  - Pairs whose difference is within three times their spread are listed in the decision record.
- **Acceptance is tied to the table.**
  - A deterministic test checks that every exhaust formula aborts (fuel above `cellFuel`).
  - Every kind has an exhaust formula that spends most of its fuel on that kind.
  - `fuel-acceptance.json` stores the table's hash, the engine and the throttle, along with each cell's fuel. A test recomputes that fuel and compares it, so stale timings fail.
- **Docs.** The semantics doc's §3 `SEARCH` line, §11's text, MEDIAN and budget lines, and the stale "75 ms" comment change in the same PR.

**Outcome.** The revision was measured twice. The first remeasurement priced plain text at 3 and the SEARCH walk at 2, set by hash-map lookups over many distinct characters and by four-part decompositions, which put a Latin `showAll` at 33% and a plain-text SEARCH at 37%. The product owner chose to make the lookups faster rather than loosen the limits: per-character lookups read flat BMP tables, folded decompositions are precomputed, and `searchStep` counts decomposed code points. The second gave the frozen table in decision 0011: realistic formulas at 23% or less in every script tested, and all 1,072 acceptance cells within 150 ms (the slowest 114 ms).

If the quick-check-passing shapes cost more than twice plain Latin per block, `textPer16CodePoints` would rise for everyone. In that case, a `nonPlainTextPer16` surcharge for them goes to the product owner, instead of raising plain text's price.

**Second revision after the build review (2026-11-25).** Three reviews of the built table found no charge-order or determinism bugs, but found these gaps. The product owner approved the fixes below, which are remeasured from scratch.

- **Composed text with one stray mark was underpriced.** Every complex shape measured was already decomposed, so one charged unit meant about one code point of work. Text like 32,766 copies of U+1F82 followed by one U+0301 fails the quick check as a whole, and each precomposed character then decomposes into up to four code points and recomposes. The reviewers estimated about 170 ms throttled.
- **Ordinary Tamil, Bengali, Malayalam, Kannada, Telugu, Oriya and Sinhala text paid the complex rate.** Their everyday vowel signs are quick-check Maybe, though after an ordinary consonant they combine with nothing.
- **Cap-length calibration text was 32,768 code points,** one over the cap, so the text functions returned an error and their output path was never timed.
- **REPT and SUBSTITUTE charged their output in code points,** while text blocks count UTF-16 units, so REPT of an emoji paid for half its work.
- **The realistic test held two formulas to 30%,** not a quarter, and the docs said "in every script" though SEARCH over cap-length Hangul uses about 49%.

The fixes:

1. **Complex text pays for its decomposed length.** At a normalization point, text that fails the quick check pays `complexTextPer16` per started block of 16 of the larger of its UTF-16 units and the code points it decomposes to.
   - It pays in two charges, both before the slow path. The first covers its UTF-16 units, as now. Then a scan, no longer than the quick check, sums each code point's full canonical decomposition length from a precomputed table (a `Uint8Array` for the BMP, Hangul by arithmetic, and the decomposition map above it). The second charge covers the blocks beyond the first.
   - The work the slow path does (decoding, decomposing, reordering, composing, encoding) is linear in that larger count. (Reordering was then n log n per run of marks; the review below made it linear.)
   - The greatest ratio is 4 code points per UTF-16 unit (U+1F82), so the worst complex text pays at most four times what it pays now.
   - `WORK.complexUnits` counts the slow path's real work, the larger of the input's units and the decomposed array's length, not the scan's result, so the work bound fails if the scan undercounts.
2. **A Maybe that can't combine with what precedes it passes.** For a Maybe code point with combining class 0 and no decomposition of its own (93 code points at the pinned version: Indic and Brahmic vowel parts, Hangul V and T jamo, and others), composition can only join it to the code point just before it. A starter in between would be the last starter, and a non-starter in between blocks it, because its class is at least 0.
   - So the quick check keeps the previous code point. Such a Maybe passes when the previous code point is not the first element of a composition with it (`composePair(previous, cp)` is null), or when there is no previous code point. It is then a starter, and checking continues.
   - Before the composition lookup, a flat table says whether a BMP code point is the first element of any composition whose second element is a class-0 Maybe. Tamil consonants aren't, so ordinary text takes one array read per vowel sign.
   - Maybes with a nonzero class (U+0301 and 38 others) and composites whose decomposition starts with a Maybe (U+16D68, U+113C7 and the like) still fail, as now.
   - Units below U+0300 still take the fast path, and they now record the previous code point.
   - **Tests.** For every one of the 93 Maybes after every BMP code point, and after every code point above it that is the first element of a composition, the pair passes exactly when NFC leaves it unchanged. Seeded random strings over passing bases, resolvable Maybes and marks never pass while NFC changes them. Mutants that skip the lookup or ignore the previous code point fail.
3. **New text shapes, in calibration and acceptance:**
   - `tamil`, consonant plus vowel sign AA (U+0B95 U+0BBE), which must now pass. It joins plain-text pricing.
   - `greekTail`, U+1F82 repeated with a final U+0301: composed text that fails as a whole, four code points per unit.
   - `syllableTail`, LV syllables (U+AC00, U+B098) with a final T jamo (U+11A8) that composes with the last syllable: two code points per unit.

   Both tails join complex-text pricing, priced per 16 code points of decomposed length, and every exhaust formula runs on them. A tail shape puts its mark in place of the text's last code point, so the length is unchanged.
4. **Cap-length text is exactly the cap.** Shape text is cut to `MAX_TEXT_CODE_POINTS` (32,767), and a test checks that every cap-length generator returns a value, not the text-too-long error, unless it is built to.
5. **REPT and SUBSTITUTE charge their output in UTF-16 units.** The cap check stays in code points. A unit test pins REPT of an emoji at twice the blocks of REPT of a letter.
6. **The realistic check holds every row to a quarter.** The SUM and `showAll` rows drop from 30% to 25%, and a 10,000-row `showAll` of Tamil titles joins them. Two rows are recorded, not held to a quarter: SEARCH with no match in cap-length Hangul syllables (about 49%, two or three decomposed code points per syllable, held below half), and a 10,000-row `showAll` of emoji titles (about 32%, two UTF-16 units per emoji, held below 35%). Both finish inside the cell budget. The docs say "Latin, Hangul, Cyrillic and Tamil" instead of "every script", and list the two recorded rows.
7. **Docs.** Semantics §11 states the decomposed-length rule and the Maybe rule. Decision 0011 gets the new table, the new shapes and the acceptance numbers.

Not changed: the cost of a stored read, the normalization points, `searchStep` and `sortStep`, and how the table is derived.

Two design reviews, one per model, found the Maybe rule correct (0 counterexamples in over 100 million pairs, triples and seeded strings) and added the following:

- **Reordering becomes linear.** `reorder` used a comparison sort, and "scrambled" was a period-4 pattern the engine's sort handles as presorted runs. Seeded random mark order ran 1.3 to 1.8× the priced shape, and a stored text read has no length cap, so one run of marks can be as long as `cellFuel` buys. Runs longer than 16 marks now sort by a stable counting sort over the combining classes that occur, and shorter runs by insertion sort, so every slow path is linear in what it is charged. (It was 32 at the measurement; the build review found descending runs of up to 32 cost more per block than the priced shapes. At 16 the worst orders cost about what the scrambled shape does, in Node.) "Scrambled" becomes a seeded shuffle of marks from many classes, none with a case mapping (U+0345's upper case is a starter, which broke `UPPER`'s runs).
- **The resolvable Maybes are 81, not 93.** Twelve class-0 Maybes have a decomposition (U+113C5, U+113C7, U+113C8, U+16121 to U+16128, U+16D68) and still fail. The tests derive the set from the tables.
- **Nonzero-class Maybes after a plain starter pass too.** Devanagari nukta U+093C follows ड and ढ in everyday Hindi (U+095C and U+095D are composition exclusions, so NFC keeps the nukta separate), and Sinhala al-lakuna U+0DCA is class 9. A Maybe with no decomposition and a nonzero class passes when the previous code point is a starter with no decomposition of its own (so not a Hangul syllable) and the two don't compose. The previous code point is then the last starter, nothing stands between them, and it stays as it is. A starter with a decomposition is excluded: U+1E0B (ḋ) then U+0323 reorders and recomposes. The second reviewer cross-checks this rule exhaustively; the tests cover it as below.
- **The composition lookup is an exact table, not a hash.** Hangul V and T are decided by arithmetic (V composes only after an L jamo, T only after an LV syllable). For the rest, a first-element index (a BMP `Int16Array`, and a map above it) and a Maybe index select a cell in a small byte matrix. A first element followed by a Maybe it doesn't compose with (U+0B92 U+0BBE, U+1100 U+11A8) took a hash miss on a 2^31-plus key every second unit, 3 to 4× Latin on the quick check. A `maybeMiss` passing shape of exactly that joins plain-text pricing and acceptance, as do `tamil` and `hindi` (बड़ा).
- **The two charges round as one.** The second charge is `blocks(max) − blocks(units)` and is skipped at zero, through a blocks argument, so text that doesn't expand pays exactly what it pays now. A test checks that a budget covering the first charge but not the second leaves `WORK.complexUnits` at 0.
- **`syllableTail` is in acceptance, not pricing.** After its first normalization it recomposes and passes, so its pairs would charge plain Hangul's difference to the complex kind. `greekTail` fails at every normalization and is priced. U+FA6C, one BMP unit that becomes a supplementary singleton, joins `excluded`.
- **Tests that can't pass by accident.**
  - The pair test is exact (passes exactly when NFC leaves the pair unchanged) for previous code points that pass alone, and an implication (passes ⇒ unchanged) for the rest, which include the 12 composites. Mutants: a first-element table without Hangul; the previous code point not updated after a surrogate pair or after a resolved Maybe; the nonzero rule allowing a decomposable starter.
  - Seeded strings are weighted toward first elements, L and LV, and the four first elements that are themselves Maybes, and the test asserts a minimum count both of strings that pass through a resolved Maybe and of strings that fail only on a composing pair.
  - At the cap, each generator's result kind on Latin, emoji and `greekTail` text equals its kind 15 code points under the cap, and the output functions turn to an error at the cap plus one. No hand-kept exemption list.
  - `CAP_SHAPES` in the work-bound test gains every new shape, and a mutant scan that returns `text.length` fails it.
  - `tamil`, `hindi` and `maybeMiss` charge no complex units, checked directly.
  - REPT's test compares unit deltas at a count large enough that block rounding can't hide a factor of 2.
- **Cap-length runs reach the cap in every shape.** Emoji and supplementary shapes run at 2,048 items too, cut to 32,767 code points. A tail shape puts its mark only on cap-length text, not on labels or option names.
- **Still complex, and recorded:** a nonzero-class Maybe after a decomposable starter or another mark, such as Yoruba ẹ́ or Navajo ą́ in NFC. That text pays the complex rate at every normalization point.

**First remeasurement of the second revision.** It priced plain text at 3, not 2. In Chromium, PROPER and UPPER of Tamil and Hindi ran at about 2.2 list items per block, against 1.3 for Latin and 1.7 for emoji, the worst shape before, and a cost of 3 would put the 10,000-row `showAll` rollups at about 32%. Under the product owner's standing choice of speed over looser limits, the measurement was stopped and three things were made faster, with no change to any charge:

- **The quick check decides an ordinary Maybe with array reads.** When the previous code point can't start a composition (a flat table, with Hangul L jamo and LV syllables marked as starting one), a class-0 Maybe passes, and a nonzero-class one passes after a plain starter, without a function call. Otherwise one byte of the composition table decides it, and only Hangul jamo and code points above the BMP take the general path.
- **Planes 1 and 2 have flat class tables,** like the BMP, so emoji and supplementary scripts take no hash lookup.
- **Case mapping and folding run in one pass** over UTF-16 units into a reused buffer, with no array of code points and no mapped copy. UPPER of Latin runs about 3× faster and PROPER 2×.

A Chromium run of the text pairs alone put the slowest passing shape (PROPER of `maybeMiss`) at about 0.63 of its earlier time, and every plain-text pair below the old Latin price. The full measurement was then rerun.

**Outcome of the second revision.** Plain text stays at 2 (the slowest passing shape, PROPER of `maybeMiss`, at 1.29 list items per block), complex text falls from 9 to 5, and `zoneLookup` rises to 2 on a ratio of 1.00, rounded up as the method says. `cellFuel` is 216,609. Every ordinary realistic row is at 23% or less in Latin, Hangul, Cyrillic, Tamil and Hindi; Hangul SEARCH (49%) and emoji `showAll` (32%) are recorded. All 1,167 acceptance cells finish within 150 ms on throttled Chromium; the slowest is 91 ms.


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
   - **Adversarial:** for every kind, the worst known formula, or one that exhausts `cellFuel` where that is reachable, finishes within 75 ms at p95 on the throttled profile (150 ms once the cell target became 100 ms).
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
  - `formulaGraphStatus(schema, definitions)`, added in M3 PR 6c for the server ([decision 0053](../decisions/0053-formula-graph-status.md)).
- **Types:**
  - `EvaluateInput`, `EvaluationResult`, `EvaluationState`;
  - `RowSource`, `SchemaSnapshot`, `StoredValue`, `CellKey`, `Cell`, `Value`, `ReasonCode`;
  - `ZoneData`, `ZoneContext`, `DateContext`;
  - `SortRow`, `Group`;
  - `FilterCell`, `FilterResult`, `PreparedFilter`.
  - `GraphStatus` (M3 PR 6c).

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

**Amendments from building and reviewing PR 10** (independent reviews by Opus and Fable; neither found a disagreement between `prepareFilter` and `filterMatches` over 500,000 fuzzed pairs):

- **Person and relation filter cells take item ids.** Section 7 filters person by item id, while section 9a's `StoredValue` gives formulas person display names. So `filterCellOf` takes the row's person ids for a person property and its readable edge targets for a relation, not `getValue`'s names. Its documentation says so.
- **`filterCellOf` prepares once per property object.** Property objects are snapshots: a schema change yields a new object, prepared afresh, and an in-place change isn't seen.
- **Whole-view states are the view's job.** The export list is unchanged: a view reads each cell of the columns it filters, sorts or groups on with `cellValue`, and if any is in a state, shows the strongest (`notAvailable`, `updateRequired`, `calculating`) for the whole view. The demo does this, and its test checks it.
- **One sort key.** `sortRows` takes one key and breaks ties by row id, and `groupRows` orders rows within a group the same way, so a view with several sorts, or a sort inside groups, reapplies its own order by rank. Multi-key sorting is out of scope for M3a, with relation sorting.
- **The demo lives in `src/demo/`** (`demo.ts`, `bin.ts`), so its entry point is covered by the repository's `bin.ts` coverage rule.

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
