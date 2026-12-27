# 0172: Totals under a table's columns are chosen in the view and worked out on the device

- Status: accepted
- Date: 2026-12-27
- Plan: [column-totals.md](../design/column-totals.md)
- Evidence: `packages/formula/src/totals.test.ts`, `packages/schema/src/view-parts.test.ts`, `apps/server/src/upload/databases.test.ts`, `apps/server/src/agent/summary.test.ts`, `apps/web/src/database/totals.test.ts`, `apps/web/src/database/columnTotals.test.tsx`, `apps/web/e2e/column-totals.spec.ts`

## Context

A table couldn't say what a column adds up to. People asked chat, which needs AI, and had nothing to check its answer against.

## Decision

**A view keeps which total each column has**, as `columnTotals`: a word by property id, or `title` for the names' column. Everyone who sees the view sees them. The figure isn't stored or synced: each device works it out from the rows it shows. No migration.

**It is saved as widths are** ([decision 0161](0161-column-widths.md)): a change names only the column it touched (`total:<property>`), an app that knows of no totals leaves them as they were, and someone who can only view chooses for themselves until they leave the page. Exports, imports and copies carry them with their columns.

**The kind is any short word, not a fixed list.** An app leaves out a view it can't read, so a fixed list would make views disappear from older apps when a kind is added. An app draws nothing for a kind it doesn't know, or one that no longer fits the column, and leaves it stored.

**The figures follow the view's filter**, and the names' place in the line says "40 of 99 rows" while one applies. Both numbers count only rows the person can read, so for a guest neither tells of rows they can't open.

**Sums are exact, and averages are divided exactly before rounding** (`exactTotal` in `packages/formula`). The formula engine's own sum rounds past 15 digits as it goes, so sorting a table could have changed its total.

**What isn't ready or is in error is said, not left out.** A formula or rollup cell without a result puts its words in the figure's place; cells in error are counted ("3 errors").

**The rows are drawn first and the figures after**, and a press or a scroll works nothing out again.

**A key pressed on a button in the table is that button's.** With a cell selected, Enter on a column's heading used to open the cell. An arrow key still goes to the rows.

## Consequences

- A total agrees with what chat says of the same stored column without a filter. The exception is an average past a thousand million million, where Postgres keeps 16 digits and chat's answer loses its decimals.
- The server goes first. An earlier server refuses changes to totals, and drops them from any view changed there.
- SPEED
- Not included: totals on boards, per group and medians, and chat reading a view's totals.
