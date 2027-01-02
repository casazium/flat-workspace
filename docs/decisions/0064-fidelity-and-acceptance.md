# 0064: Import fidelity, golden files for every type, and the import timings

- Status: accepted
- Date: 2026-12-11
- Evidence: `packages/import/src/readers/markdown.ts`, `readers/html.ts`, `build.ts`, `folders.ts`, `reasons.ts`; `packages/editor/src/schema.ts` and `validate.ts` (`align`); `apps/server/src/imports/plan.ts` (multi-select cells read again); golden files in `fixtures/open-formats` (`markdown/callouts`, `footnotes`, `raw-html`, `folder-database`, `html/media`); `packages/import/src/coverage.test.ts`; `apps/web/bench/import.bench.ts` and `import-export.ts`
- Plan: [M4](../design/m4-import.md), PR 5 of 5 (the fidelity work, golden files for every block and property type, the timings)

## Context

The fidelity report drove the plan's list: Markdown footnotes (0.50), local images (0.63), links (0.68), tables (0.75) and raw HTML (0.50); HTML images (0.00), links and tables, and a defined mapping for `<mark>`, captions and `<h4>`–`<h6>`. The plan also asked for a golden file for every MVP block and property type in each format that can express one, a test saying so where a format can't, and the import timed at the plan's size on the real stack.

The score is honest only if "exact" means nothing a person would miss was lost. Each change below either keeps something the old output lost, and so earns "exact", or keeps it as "approximate" with a reason a person can read.

## Decision

- **Table alignment is part of our format.** A table cell has an optional `align` (`left`, `center` or `right`; null by default), checked by `parseDoc` and drawn as `text-align`. Markdown's `:---:` columns and HTML's `align` attribute or `text-align` style set it. The schema's fingerprint changes, so devices load their copies of pages again once. The editor shows alignment but has no control to change it yet.
- **Footnotes become numbered notes.** A reference shows `[n]` in the text, numbered in the order the text first refers to each note. A heading **Notes** and a numbered list at the end of the page hold them in that order, item n for `[n]`, a note's own references numbered as they're read. A definition nothing refers to comes after, numbered on, and is reported. Counted as exact: the text, its numbering and every note are kept. Notes don't link back to their references, because our format has no links to a block yet; when it does, they should.
- **HTML inside Markdown is read as HTML.** A block of it goes through the HTML reader, so `<details>` is a toggle, `<aside>` a callout and `<table>` a table, and a `<script>` is dropped and reported as the HTML reader reports it. A container left open with Markdown before its closing tag, as GitHub pages write `<details>`, holds that Markdown, read as Markdown. Inline, `<br>` is a line break, `<img>` an image, and a mark tag (`<b>`, `<u>`, `<code>` and the like) a mark over the Markdown up to its closing tag. Anything else inline stays as text, as before. A piece the HTML reader read entirely exactly is exact; otherwise it's "read with changes" (`raw-html-changed`), and the HTML reader's own items, such as the dropped script, are added to the report.
- **GitHub's alerts are callouts.** A quote whose first line is exactly `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` (any case) becomes a callout with ℹ️, 💡, ❗, ⚠️ or 🛑. Text after the marker on its line, or another word, leaves it a quote.
- **Images on the web are image blocks by address**, as an image pasted into the editor is (M1). The server never fetches them. An image alone in its paragraph is exact, as for an image in the export; mid-sentence it moves to its own line, reported as before. In a table cell, or with an address that isn't http or https, it stays a link.
- **A link to a page whose text is that page's title becomes an exact mention**, since a mention shows the title. With other text, a part of the page or a title, it's still reported.
- **HTML's `<mark>` becomes bold**, reported (`highlight-as-bold`): pages have no highlight, and bold keeps the emphasis. `<h4>`–`<h6>` stay level 3 headings and captions a paragraph above their table, reported, as before; those are their mappings.
- **Lists in front matter are multi-selects.** In a folder imported as a database, a key whose values are YAML lists of plain values (or missing) is a multi-select column, its options the items in first use. An empty list is no value. A list holding a map, or an item with `, ` in it (it couldn't be read back from the cell's text), leaves the column text. On a re-import a multi-select cell is read by option names, like a select's.
- **Golden files for every type.** `coverage.test.ts` lists every block type in `packages/schema` (and mentions) for Markdown and HTML, and every property type for CSV, Markdown and HTML. Each entry is the golden file that shows it, checked to hold one, or the reason the format can't express it. A new block or property type fails the test until it has one or the other. The formats can't express: link cards (they're how the editor shows a pasted link), people, relations, formulas and rollups (they need the workspace's members or rows; a CSV holds a formula's results), a multi-select in CSV (a cell has no list syntax), and any database in HTML (its tables are tables).
- **Timings on the real stack** (`pnpm --filter @workspace/web bench:import`, not in CI): see Timings.

## Scores

Over the golden files (`pnpm --filter @workspace/import fidelity`), before and after:

| Format | Before | After | Golden files |
| --- | --- | --- | --- |
| Markdown | 0.8534 | 0.862 | 8 → 12 |
| HTML | 0.723 | 0.7448 | 5 → 6 |
| CSV | 0.8309 | 0.8309 | 45; column types right in 45 |

Raised on the golden files that existed: `markdown/links` image 0.625 → 0.75; `markdown/raw-and-notes` footnotes 0.5 → 1 and HTML 0.5 → 0.875; `markdown/tables` table 0.75 → 1. No construct dropped. The new golden files bring constructs that are dropped by design, such as a script and a comment in raw HTML (0), which weigh on the per-format means; the ratchet is per construct and golden file.

## Alternatives considered

- **A highlight mark for `<mark>`:** a new mark in our format with no way to make one in the editor. Bold keeps the emphasis until the editor has highlighting.
- **Footnotes as text at the end, as before:** keeps the words but loses the numbering a reader follows.
- **Fetching web images into attachments during the import:** the server would fetch arbitrary addresses for any member (a request forgery risk) and store files nobody chose to upload. Showing them by address, as the editor does, keeps both out.
- **Data URLs (`data:image/png;base64,...`) as attachments:** left out of this PR. They are rare in exports, and decoding untrusted base64 into stored files needs the attachment checks run on bytes that never came through an upload. They stay skipped and reported.

## Timings

`pnpm --filter @workspace/web bench:import` on the end-to-end stack, on a developer machine (Apple silicon, every service and Postgres local), three runs, 2026-12-11. The export is `apps/web/bench/import-export.ts`: 1,000 Markdown pages in 10 folders, 200 images (6 MB in all, the images incompressible) and a 10,000-row CSV of six columns, imported through the import screen.

| Measure | Result | Target |
| --- | --- | --- |
| Import, end to end: upload, read, write, result on screen | 25.5–26.0 s (upload and read 1.6 s, writing 23.9–24.4 s) | under 2 minutes |
| Another member's edit reaching a third member, before the import | median 6–7 ms, p95 20–22 ms | — |
| The same, during the import | median 10 ms, p95 12–13 ms (about 115 edits each run) | not slowed past M2's |
| What a new member's device downloads afterwards | 21,026 operations for 21,026 live rows: one per row | no churn left behind |
| A new device opening the imported 10,000-row database, first sync included | median 1.79–1.86 s | as for the same rows written otherwise |
| The same for the same pages and rows written straight to Postgres | median 1.15–1.23 s | — |

## Consequences

- **The import target is met** with room: about 26 s against 2 minutes, with typing in the workspace unaffected while it runs.
- **The import leaves no churn.** A new member's device downloads one operation per live row, the same as for rows written straight to Postgres, before any compaction runs. The risk the plan named for large jobs (10,000 rows written at once in the workspace's bucket) didn't happen, because a first import writes each row once.
- **First sync is not met as the plan wrote it.** The plan asked that a first sync after the import stay within M3's timings for the same row count. M3 timed 10,000 rows at 295 ms, but in Node, not in the app; in the app, the same pages and rows written straight to Postgres open on a new device in about 1.2 s. The imported workspace takes about 1.8 s, half as long again. Both devices download the same operations and the same bytes (6.5 MB), and the table appears only once each sync is done, so the difference is in the sync, not the import's writes or the table. It was the rows' ids, since put in order ([0210](0210-imported-rows-ids-in-order.md)).
- **The plan asked for these on staging-sized hardware** (2 vCPU, 4 GB). The bench needs the end-to-end stack, so it ran on a developer machine. The demo script times the same export by hand on a server: `node apps/web/bench/import-export.ts` writes it.
- Devices load their copies of pages again once, for the new `align` attribute.
