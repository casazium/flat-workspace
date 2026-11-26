# 0011: Fuel costs and budgets for formula language version 1

- Status: accepted
- Date: 2026-11-25
- Evidence:
  - [docs/design/formula-semantics.md](../design/formula-semantics.md), sections 3, 9a and 11;
  - [the evaluator plan](../design/formula-evaluator-plan.md), PR 9 and its revision after review;
  - the measurements in [`packages/formula/fixtures/fuel-calibration.json`](../../packages/formula/fixtures/fuel-calibration.json);
  - the acceptance times in [`packages/formula/fixtures/fuel-acceptance.json`](../../packages/formula/fixtures/fuel-acceptance.json).

## Context

Every formula cell pays fuel for its work, from a cost table that is part of the language. Every client and the server use the same table, so each one stops a heavy formula at the same point with the same result. The table freezes before any formula can be saved. After that, changing a cost, adding a kind, or changing where costs are charged needs a new language version.

PR 8 made every kind of work inside a cell pay in proportion to its size. This record sets the costs and the two budgets from measurement.

Targets, on Chromium with 4× CPU throttling (a stand-in for a mid-range phone):

- **The 100 ms cell target sets the budget.** The guarantee is that every cell finishes within 150 ms, the target plus half, which is the acceptance limit.
- **A pass at its budget takes about 2 s,** the cold-pass target.
- **Realistic heavy formulas use about a quarter of the cell budget or less,** in the scripts tested, with recorded exceptions.

## Options

| Option | For | Against |
| --- | --- | --- |
| Fit per-kind costs to whole-cell timings (the plan's linear program, then least squares, then isolation-first fits) | Uses end-to-end timings directly | Tried and abandoned. Work kinds come bundled in fixed ratios (nodes with operators, text with list items, per-cell overhead with everything), so every fit attributed some kind's time to another. One priced arithmetic at 27 µs per `+`. |
| **Measure each kind with formula pairs that differ only in that kind** | Isolated by construction; a test proves every pair isolates its kind at its full size | Needs designed pairs, and a cell's one node must fold into the cell's price |
| Keep the provisional table | No work | Unmeasured; PR 8's reviews showed real gaps |

## Decision

**Method.**

- For each kind, pairs of formulas run through the real evaluator. A pair's two formulas differ only in that kind's units and in kinds priced before it.
- A pair's price is its median time difference, less the kinds already priced, over its unit difference. A kind's price is its worst pair.
- Pairs that read relations or rollups add back the dirty-check edges their baseline pass made. The edge check itself is timed on its own.
- Nothing is clamped. A pair whose price isn't positive is refused, and a pair whose difference is within three times its samples' spread is listed below.
- Measurements run with unlimited fuel, so no pair is cut short. Each sample runs at least 100 ms, and each pair takes the median of 7. Cheap pairs run 32 copies.

**Derivation.**

- In each reference engine, Chromium and WebKit, a kind's ratio is its price over a list item's.
- Its cost is the highest ratio rounded up, and at least 1.
- T, the time of one unit, is the largest throttled-Chromium price per unit of cost. That is `listItem`, the anchor, at 462 ns.
- The budgets are the time targets divided by T.

**Product-owner decisions (2026-11-25).**

- **The cell target is 100 ms, not 50.** A 10,000-row SUM rollup over decimals takes about 19 ms throttled, over a third of 50 ms.
- **The first freeze was revised after three independent reviews.** They found charges that depended on how the code happened to be written, an unpriced SEARCH walk, untested text shapes, non-Latin workspaces near the limit, and calibration checks that could pass by accident. The changes:
  - **Complex text is decided by the NFC quick check, and pays at stated normalization points.** Those points are:
    - a stored text read;
    - a text-function argument;
    - produced text;
    - each normalization in a fold key.

    The flags come from the pinned Unicode tables, with no module state. Precomposed Hangul, Cyrillic, Greek, CJK and emoji pass the check and pay only plain-text fuel.
  - **`SEARCH` pays `searchStep` per code point of the folded decompositions its window enters.**
  - **`MEDIAN`'s sort pays its own kind, `sortStep`,** not `listItem`, the anchor.
  - **Every text shape is measured.**
    - Plain-text pricing takes the worst of six passing shapes: Latin, Hangul syllables, Cyrillic, CJK, emoji, and 4,096 distinct ideographs.
    - Complex-text pricing takes the worst of five failing shapes: decomposed jamo, a base with one mark, one long run of scrambled marks, deep decompositions, and excluded or singleton characters.
- **The per-character lookups are flat tables, not hash maps.** The first remeasurement priced plain text at 3, set by text of thousands of distinct characters, and the SEARCH walk at 2, set by four-part decompositions. That put a Latin `showAll` at 33% and a plain-text SEARCH at 37%. The chosen fix was speed, not looser limits:
  - case mapping, folding, letter tests and combining classes read fixed-size BMP tables;
  - folded decompositions are precomputed.

  Every lookup gives the pinned table's answer for all 1,114,112 code points.
- **A second revision after the build review (2026-11-25).** Three reviews of the built table found gaps, and the product owner approved fixing them before the freeze:
  - **Complex text pays for its decomposed length.** It pays per started block of 16 of the larger of its UTF-16 units and the code points it decomposes to. Composed text with one stray mark (U+1F82 repeated, then U+0301) decomposes to four code points per unit and had been underpriced.
  - **A quick-check Maybe is decided from the code point before it.** A class-0 Maybe with no decomposition passes when it doesn't compose with what precedes it. A nonzero-class one passes when it follows a starter with no decomposition and doesn't compose with it. So everyday Tamil, Bengali, Malayalam, Kannada, Telugu, Oriya and Sinhala vowel signs, and the Hindi nukta, pay plain-text fuel. Exhaustive pair tests and two reviewers' runs over hundreds of millions of strings found no text that passes while NFC changes it.
  - **Reordering marks is linear.** Runs longer than 16 marks sort by a stable counting sort over the 50 combining classes that occur, and shorter runs by insertion. After the measurement, the build review found that insertion up to 32 marks let a run of descending classes cost more per block than the priced shapes; lowering it to 16 removes the worst of that work, though a nearly sorted run of 17 to 32 marks now takes the counting path. In Node, which runs Chromium's engine, the worst orders (runs of 16 to 48 descending classes) then cost about 550 ns per block, about what the scrambled shape costs and below the 610 of the shape that sets the price. The committed timings were measured before this change and before a fix for a leading U+FEFF; neither changes any charge.
  - **Faster text paths, with no change to any charge:** a resolved Maybe takes array reads only, planes 1 and 2 have flat class tables, and case mapping and folding run in one pass. The first remeasurement of this revision priced plain text at 3, set by Tamil and Hindi PROPER. The product owner's standing choice was speed over looser limits, and after these changes plain text measured at 1.29 list items per block.
  - **New shapes:** Tamil, Hindi, and `maybeMiss` (first elements followed by Maybes they don't compose with) join plain-text pricing. Composed Greek with a final mark joins complex-text pricing. Every shape, including LV syllables with a final jamo, joins acceptance at the full cap of 32,767 code points; the calibration text had been one code point over the cap.
  - REPT and SUBSTITUTE charge their output in UTF-16 units, like every other text charge.

**The table.** Units are one list item, about 0.46 µs on throttled Chromium:

| Kind | Cost | Kind | Cost |
| --- | --- | --- | --- |
| `node` | 1 | `listItem` | 1 |
| `propertyRead` | 1 | `sortStep` | 1 |
| `arithmetic` | 1 | `dateField` | 2 |
| `nonIntegerAdd` | 4 | `zoneLookup` | 2 |
| `comparison` | 1 | `relationEdge` | 1 |
| `wholePowerDigit` | 1 | `rollupRow` | 1 |
| `transcendental` | 8 | `exponentStep` | 3 |
| `textPer16CodePoints` | 2 | `cell` | 3 |
| `complexTextPer16` | 5 | `edgeCheck` | 1 |
| `searchStep` | 1 | `searchCodePoint` | 1 |

- `cellFuel` = **216,609** (100 ms ÷ T)
- `passFuel` = **4,332,184** (2 s ÷ T)

What set the larger costs:

- **`complexTextPer16` (5):** set by deep decompositions and excluded composites in Chromium, at 4.8 list items per block. Scrambled marks fell from 9 to about 4 (3.97 in Chromium) once the sort became linear.
- **`transcendental` (8):** EXP, LN and real powers.
- **`nonIntegerAdd` (4):** exact decimal addition.
- **`exponentStep` (3):** MOD at the widest exponent gap.
- **`cell` (3):** a cell's own overhead, its one node folded in.
- **`zoneLookup` (2):** its ratio to a list item is 1.00 in Chromium (0.98 and 1.03 in earlier runs), and the method rounds every ratio up. It is recorded as measured, not adjusted.

**Acceptance.**

- **Adversarial: all 1,167 planned cells finish within 150 ms at p95 on throttled Chromium.**
  - What was timed:
    - every calibration generator at the text cap in Hangul syllables and at the List cap;
    - every exhaust formula on each of the 18 text shapes at the text cap, and at the List cap.
  - The slowest is a cap-length List comparison of `maybeMiss` text, at 91 ms. The next is 84 ms.
  - A deterministic test checks that every exhaust formula meant to run out of fuel does, and that each spends most of its fuel on its kind.
  - The committed times carry the table's hash. A test checks that every planned cell is recorded within 150 ms, and that the code still charges the recorded fuel for every exhaust formula and every fifth generator.
- **Realistic, checked in CI under the frozen table:**

  | Formula | Share of `cellFuel` |
  | --- | --- |
  | 10,000-row SUM rollup over decimals | 23% |
  | 10,000-row `showAll` rollup, of Latin, Hangul, Cyrillic, Tamil or Hindi titles | 23% |
  | MEDIAN of a 10,000-row rollup | 23% |
  | SEARCH with no match in cap-length plain text | 19% |
  | text functions three deep on cap-length Latin, Hangul or Tamil | 8% |
  | 10,000-row count rollup | 5% |

  Recorded, not held to a quarter, and each held in CI to its share rounded up to the next percent:

  | Formula | Share of `cellFuel` | Why |
  | --- | --- | --- |
  | SEARCH with no match in cap-length Hangul syllables | 49% | The window walks two or three decomposed code points per syllable |
  | 10,000-row `showAll` rollup of emoji titles | 32% | An emoji is two UTF-16 units |
  | text functions three deep on cap-length LV syllables with a final jamo | 17% | Read as complex once, composing as it is read |
  | the same on scrambled marks | 12% | Read as complex once, sorted as it is read |
  | the same on a base with one mark | 9% | Read as complex once |
  | the same on Yoruba or Navajo text with tone marks (ẹ́, ą́) | 57% | NFC already, but a mark on a precomposed letter fails the quick check at every normalization |
  | the same on a mark after another mark | 41% | Fails at every normalization |
  | 10,000-row `showAll` rollup of titles with such marks | 60–69% | Each title's read and the joined text take the slow path |

  The last three are real text: a workspace in Yoruba pays the complex rate wherever its text is normalized. The quick check can't decide a mark after a precomposed letter or another mark from the code point before it; a later language version could decide more of them.

  All of these finish. Composed Greek with a final mark, three deep at the cap, runs out of fuel: every one of its seven normalizations pays for four code points per unit. A 10,000-row Hangul workspace pass completes within `passFuel`.

**Recorded.**

- **Machine:** Apple M4 Pro, macOS (darwin 27.2.0).
- **Engines:** Chromium 159.0.8154.6, also with 4× CPU throttling; WebKit 27.2; Node 26.13.1. Pages were cross-origin isolated, so timers keep full precision.
- **Load:** other sessions and a browser were running, and three CI jobs ran on this machine during the first minutes. The load average was 2.6 at the start (7.2 over the previous 15 minutes) and about 2 to 4 during the run.
- **Node:** recorded only, and never sets the table. No kind there is more than twice as slow, relative to a list item, as in the reference engines.
- **Firefox:** not installed, and not measured.
- **Committed:** the raw samples, with each pair's units, every repetition and the checked edges.
- **Tests:**
  - the derivation reproduces `fuel-costs.v1.json` from the samples;
  - every pair's units still match what the code charges at its full size;
  - every pair is present exactly once in each role's engine;
  - another test pins the table.
- **Pairs within three times their spread** (weak evidence). Most of these kinds also have a stronger pair. `relationEdge` and `rollupRow` have only their one pair, whose time is mostly the dirty check's add-back; both are under a list item, so their costs sit at the floor of 1:
  - Chromium: walking 10,000 numbers, `T`, `VALUE` and reads of Latin, and the blank-titled rollup pair.
  - Throttled Chromium: walking and counting 10,000 numbers, `T` and reads of the passing shapes, and the blank-titled edge and rollup pairs.
  - WebKit: 34 such pairs, mostly reads, `T` and `VALUE`, whose timer is the coarsest.

## Consequences

- No formula can keep a phone-class browser busy for more than about 150 ms in one cell, or stall a pass for more than about 2 seconds. Every client stops the same formula at the same point.
- Realistic heavy formulas fit within a quarter of the budget in Latin, Hangul, Cyrillic, Tamil and Hindi workspaces alike; SEARCH over long Hangul text and rollups of emoji titles are recorded exceptions that still finish.
- Exact decimal addition and complex-text normalization remain genuinely slow. Making either faster would let a later language version lower its cost.
- Version 1's table is now frozen. A cost change, a new kind, or a change in where costs are charged needs a new language version.
- The warm-pass redesign may change only per-pass setup and the dirty check, which are outside cell fuel.

Revisit if measurements on real phones, or on Firefox, show a kind more than twice as slow relative to a list item as in the reference engines.
