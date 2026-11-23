# M3a formula evaluator: build plan

Status: **approved by the product owner on 2026-11-23. PRs 1 and 2 are merged and PR 3 is in progress.** The behavior is defined by the approved [evaluator semantics](formula-semantics.md). If this plan and that design disagree, the design wins.

## Scope

M3a is the section 9a `evaluate` function for workspace members, fully local, with fixture zones and no server. It includes the `updateRequired` cell state and the row-only guest gate.

It excludes the write contract and guest sync scopes (M2/M3b), database guests (M3c), the "update required" view gate (M3d), and editor warnings (section 15), which need the editor.

## The Unicode gate

The product owner approved Unicode-3.0 data on 2026-11-23 ([decision 0010](../decisions/0010-unicode-data.md)). Until PR 8 imports the pinned tables and their license notice:

- **No Unicode-derived data is committed**, generated or copied. This includes CaseFolding, case mappings and NFC tables.
- Text functions take a `TextData` interface. The only implementation in the repo is an in-house ASCII one, used by tests.
- `evaluate` is **not exported** from the package entry point, and a test asserts this. No app can call it, so it can't ship with partial text behavior.
- Formulas in the corpus and golden vectors that need non-ASCII folding or NFC stay on an explicit pending list.

PR 8 removes the gate. PRs 1 to 7 don't depend on the data.

## Pull requests

Each one leaves the repo buildable, tested and above the coverage thresholds.

| PR | Contents | Design sections | Main proof |
| --- | --- | --- | --- |
| 1 | Value and cell types, `canon`, `snap`, exact add and subtract, `fuel-costs.v1.json`, corpus expected values, pending-list harness | 1, 2, 11 | Exact-rational oracle; measured add cost |
| 2 | In-house `exp`, `ln`, `log10`, `pow`, double-double integer power | 2 | 1 ulp against a high-precision oracle; banned-API test |
| 3 | Arithmetic operators, conversions, math functions, rounding, `MOD` (`&` moves to PR 4) | 2, 4, 5 | Golden vectors for each rule |
| 4 | Text functions over `TextData`, with the output cap | 3 | Cap boundaries; size checked before allocation |
| 5 | Dates and zones, logic and information functions | 6 | Transition and calendar boundaries with fixture zones |
| 6 | Comparison, sort, group, filter, aggregates, rollups | 7, 8 | Ordering laws as property tests |
| 7 | `evaluate`: graph, cycles, depth, fuel, state precedence, dirty closure, guest gate | 9, 9a, 10, 11, 12 | Incremental result equals a full recompute; leak-surface diff |
| 8 | Pinned Unicode tables, real `TextData`, public export | 3 | Unicode conformance vectors; pending list empty |

## Testing

- Every test file has positive, negative and edge-case suites, with the enforced coverage thresholds.
- **Corpus:** PR 1 adds an expected result for all 60 formulas, derived from the design by hand and not from the evaluator's output. A formula on the pending list must not pass yet, so a stale entry fails the build.
- **Oracles** are written separately from the code they check, so a shared mistake can't pass both.
- **Engines:** golden vectors run on V8, JavaScriptCore and SpiderMonkey through Playwright, with no new package. CI installs Chromium and WebKit today, so PR 1 adds Firefox to that install step. They compare values and fuel.
- **Mutation:** each numeric and ordering rule gets a mutant test like the parser's, proving the suite can fail.
- **Fuel:** the version 1 cost table stays provisional until PR 7 calibrates it against measured time. It freezes before any formula can be saved.
- **Performance:** PR 7 measures the 10,000-row warm and cold passes on the throttled phone profile against section 11. Timing runs are coordinated with other sessions on this machine.

## Review

- PRs 1, 2 and 7 each get independent review by more than one model, because mistakes there are hardest to find later.
- Every review compares the code against the design text. This is also the first independent check of the draft 5 wording. A wording fault goes back into the design before the code changes.

## Done when

- All 60 corpus formulas and all 80 functions pass, with an empty pending list.
- `pnpm test`, `test-policy`, `boundaries`, `typecheck`, `license-audit` and `clean-room` pass in CI.
- The section 11 targets are met, or the measured gap is brought to the product owner.
- A short demo script exists and decision records are current.
