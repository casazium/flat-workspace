# Partner demo: pricing and the import check

Phase 1 of [the partner-demo design](../design/partner-demo.md). About ten minutes, on a shared screen.

## Before the call

```bash
pnpm install
pnpm --filter @workspace/web dev
```

The calculator is then at <http://localhost:4320/pricing>.

If the partner has agreed to it, unzip their export into a folder outside the repository. Never copy it into the repository, and delete it after the call (CLAUDE.md: fixtures are written in-house).

## 1. What they'd pay (3 minutes)

1. Open <http://localhost:4320/pricing?members=25&seat=20>. A 25-person team at $20 a seat pays $500 a month; Team is $99, a saving of $401 a month or $4,812 a year.
2. Change to their own figures. For an agency, add the contractors they pay seats for: 15 members and 60 contractors at $12 is $900 a month against $99.
3. Point at "As your team grows": the flat price steps at 4, 11 and 101 members, so at very low seat prices there are sizes where per-seat is cheaper. The list says exactly where, up to 500 members.

Prices are proposals; ask what they'd expect to pay.

## 2. What happens to their content (5 minutes)

Run the check on the in-house demo workspace first, so they see what a report looks like:

```bash
pnpm --filter @workspace/import check ../../fixtures/open-formats/demo-workspace
```

Expect: 4 pages and 1 table in 3 folders, 86% carried over exactly, and a short list of what changes (headings past level 3, footnotes, a missing image, formulas kept as text, merged table cells, styles and comments left out). The table's columns are read as text, date, number and checkbox. Add `--details` to see file, table and column names.

Then, with their permission, run it on their export:

```bash
pnpm --filter @workspace/import check /path/to/their-export --out ~/their-report.md
```

The saved report leaves out file, table and column names and excerpts (tables and columns show as "Table 1", "Column 1"); add `--details` only if they want those in it. Titles from their current tool may look raw (for example with id suffixes): we read open formats as they are and don't special-case any product.

## 3. Ask (2 minutes)

- Is anything in "What changes" a deal-breaker?
- Which of their databases would they move first?
- Would they run this themselves on a web page, with nothing uploaded? (Phase 2 is that page: [its demo](import-check.md).)
