# 0013: Coded import reasons and a local import check

- Status: accepted
- Date: 2026-11-25
- Evidence: [docs/design/partner-demo.md](../design/partner-demo.md), `packages/import/src/reasons.ts`, `packages/import/src/check/`

## Context

Partners need to see what would happen to their content if they moved (phase 1b and 1c of the partner-demo design). The importer already reports every construct as exact, approximate, skipped or failed, with a reason. But reasons were free text, several built from run-time error messages, so no test could prove every reason a team might see had a plain sentence, and raw errors could reach the screen.

## Options

| Option | For | Against |
| --- | --- | --- |
| A hand-kept table from reason text to plain sentences | No change to the readers | Can't be complete: reasons are interpolated, and a new one passes every test while showing raw text |
| **A stable code on every reason, with the plain sentence beside its text in one typed table** | A reason without a plain sentence doesn't compile; raw errors become parameters shown only in details | Every reader call site changes once |
| Browser-only import check first | No upload, no command | Host parity, browser memory limits and ZIP safety stand between today and a first interview |
| **A local command first, the browser page second** | Runs the existing importer with its memory and time limits; usable in interviews now | The partner's export is on our machine for the call |

## Decision

- Every report reason is created by `because(code, params)`. `REASONS` in `reasons.ts` holds each code's stored text, unchanged from before, and its plain sentence; `ReasonCode` is its key type. Report items gain a `code`. The fidelity score counts constructs by outcome and never reads reasons, so the baseline doesn't move.
- `packages/import/src/check/` turns a bundle into a report (`checkReport`) and Markdown (`toMarkdown`), with no UI imports, so the browser page can reuse them. Changes that read the same to a person (an `<h5>` and a deep Markdown heading) are merged.
- `pnpm --filter @workspace/import check <folder>` runs the importer on an unzipped export and prints or saves the report. It ignores operating-system files and never follows links. File names and excerpts are left out of the saved report unless `--details` is given.
- Partner exports are used only with permission, on our machine, never committed, and deleted after the call.

## Consequences

- Adding a reason means adding a code with a plain sentence; the compiler enforces it.
- The browser import check (phase 2) gets its own design pass, with the parity, memory and ZIP requirements the reviews found.
