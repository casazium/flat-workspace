# M3a demo: the formula evaluator

The M3a milestone's demo script ([evaluator plan](../design/formula-evaluator-plan.md), PR 10). It runs a small project tracker through `@workspace/formula`'s public API only, with a fixed clock and a fixture zone, so the output is the same on every machine.

```bash
pnpm --filter @workspace/formula demo
```

The source is [packages/formula/src/demo/demo.ts](../../packages/formula/src/demo/demo.ts). Its expected output is [packages/formula/fixtures/demo-output.txt](../../packages/formula/fixtures/demo-output.txt), and a test fails if the two differ.

## The data

- **People:** Ana and Börje. Börje is stored decomposed (`o` plus a combining diaeresis) and shows composed.
- **Projects:** Website, related to all four tasks, with a rollup **Hours left** that sums the tasks' **Remaining**.
- **Tasks:** four rows with a status, an estimate in hours, a done checkbox, a due date or date and time, and an owner relation. Seven formulas:

| Formula | Typed as |
| --- | --- |
| Remaining | `IF([Done], 0, [Estimate])` |
| Days left | `DAYS(DB.DATEONLY([Due]), TODAY())` |
| Due hour | `HOUR([Due])` |
| Pace | `[Remaining] / [Days left]` |
| Safe pace | `IFERROR([Pace], "due today")` |
| Urgency | `IF([Done], "Done", IF([Days left] <= 2, "Due soon", "Later"))` |
| Label | `UPPER(LEFT([Title], 1)) & ": " & [Owner]` |

- **Lab:** one row whose formulas each end in a state: a two-formula cycle, a disabled formula, one with no definition yet, one written for language version 2, one that exceeds the cell fuel, and source that doesn't parse.

The clock is 2026-11-25 09:00 UTC. The zone is one hour ahead of UTC.

## What to point out

1. **Writing with names.** The formula is typed with property names and saved with ids (`toStored`), so renaming a property never breaks it.
2. **A full pass.** Every task's formulas, and the rollup: 6 + 3 + 8 + 0 = 17 hours left. "launch" is due at 08:00 UTC, which is 09:00 local, so `HOUR` reads 9. "pick photos" is due today, so Pace divides by zero; Safe pace catches that Error with `IFERROR`.
3. **An edit.** "write copy" is marked done. The incremental pass recomputes only the cells that read what changed (its Remaining, Pace, Safe pace and Urgency, and the project's rollup, now 11), and equals a full recompute.
4. **A view.** `prepareFilter` keeps tasks with Remaining > 0, `sortRows` orders them by Days left, and `groupRows` groups them by Urgency. Labels come from `displayValue`, and values from `cellValue`.
5. **A view that has to wait.** The same view while Remaining's definition hasn't synced: every Remaining cell is `calculating`, and because the view filters on that column, the whole view shows "calculating" rather than a partial set of rows. For a row-only guest the same view shows "not available". `cellValue` gives each cell's state; the view checks every cell of the columns it filters, sorts or groups on.
6. **States.** Each lab formula's state for a member, and `notAvailable` for a row-only guest, who gets no evaluation at all. The costly formula stops just past the cell budget of 216,609 units, which takes at most 100 ms on a throttled phone-class CPU ([decision 0011](../decisions/0011-fuel-calibration.md)).

## What the demo doesn't cover

Saving formulas (the write contract, M2/M3b), database guests (M3c), the "update required" view gate (M3d) and editor warnings. The warm-pass redesign, which makes an incremental pass's cost follow the edit rather than the table size, comes after M3a with its own design review.
