# 0054: A 10,000-row database meets the 200 ms target without a formula warm pass

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 7. `apps/web/bench/databases.bench.ts`, with results in the [spike log, section 11](../spikes/spike-b-row-sync.md).

## Context

The proposal's target for M3 is that a 10,000-row database filters and sorts in under 200 ms. The [M3 plan](../design/m3-databases.md) measures it in the browser on the real stack, Chromium and WebKit, and on Chromium with a 4× CPU throttle. It builds the formula warm pass ([its design](../design/formula-warm-pass.md), stage A) only if the measurement shows formulas are what misses the target.

## Decision

1. **The target is met, and the warm pass isn't built.** On 10,000 rows of ten properties, a formula and a rollup among them, every filter and sort shows its result within 190 ms at the 95th percentile in every configuration. Most take 6–65 ms. Filtering or sorting on the formula costs no more than on a stored number.
2. **The bench stays in the repository**, run by hand like the 10,000-page bench (`pnpm --filter @workspace/web bench:databases`). It isn't run in CI: shared runners' timings vary too much to hold a 200 ms line.

## Consequences

- Removing a filter, 154 / 190 ms on the throttled CPU, is closest to the line. It is the measure to rerun when views change.
- Opening a 10,000-row database takes 312 ms on the throttled CPU. The target doesn't cover it, and the bench reports it so a later change can't slow it unseen.
- If a later feature misses the target because of formulas (more formulas per database, say, or rollups over larger databases), the warm pass's design is ready.

## Alternatives considered

- **Build the warm pass anyway.** It would add a cache with its own invalidation, for no measured gain.
- **Run the bench in CI with a looser limit.** A limit loose enough for shared runners wouldn't catch a regression worth catching.
