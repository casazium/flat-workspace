# M4 acceptance: which tests show each item

Each acceptance item from [the M4 plan](m4-import.md), with the tests that show it. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit against all four services and Postgres in CI. Server tests run against Postgres and, where they say so, the real page service. Line numbers are where each test starts, as of M4 PR 5.

## Markdown, CSV and HTML import

- `apps/web/e2e/import.spec.ts:43` a member uploads a ZIP, reads the report, chooses how a column reads, and gets pages, a link, an image and a database; `:205` a thousand pages in folders and a 5,000-row table; `:188` a tab closed after the upload and again while writing finds the import where it is.
- `apps/server/src/imports/imports.test.ts:165` pages, links, an image and a table are written as the member, and the upload is deleted; `:225` a ZIP's one top folder is taken off; `:249` the readings offered fit every cell, and the chosen one is written; `:563` the same workspace is written however often the server stops between batches.
- `packages/import/src/importer.test.ts:18` a mixed folder becomes pages, databases and attachments; `:157` the same bundle for any input order and number of workers; `:146` reading never makes a network request.

## Fidelity on the golden files

- **Every CommonMark and GFM construct mapped:** `packages/import/src/fidelity.test.ts:19` each Markdown and HTML golden file in `fixtures/open-formats` matches its hand-written outline, and every construct that isn't exact is labelled as the golden file says; `:56` no construct falls below its committed score, per golden file.
- **CSV column types right in 95% of files:** `fidelity.test.ts:38` at least 95% of at least 40 files (45 of 45 today); `:29` each file's columns, types and confidence.
- **Nothing dropped silently:** the labels above, which list every construct that was changed or left out; `packages/import/src/property.test.ts:118` every generated word in Markdown and `:128` in HTML survives into a valid document; `:138` a CSV scans back to exactly its cells. `packages/import/src/readers.test.ts:161` HTML inside Markdown: a script is dropped and reported, and no event handler is kept.
- **The scores the import check publishes:** `fidelity.test.ts:48` they are this build's.
- What was raised in PR 5, and the scores before and after: [decision 0064](../decisions/0064-fidelity-and-acceptance.md).

## Golden files for every block and property type

- `packages/import/src/coverage.test.ts:82` each block type, mentions included, has a golden file in Markdown and in HTML; `:86` each property type in CSV and in Markdown (a folder as a database); `:96` the lists hold every block and property type in `packages/schema`, so a new type fails until it has a golden file or a reason; `:115` every format that can't express a type says why.

## Idempotent re-runs

- `apps/server/src/imports/reimports.test.ts:533` importing an export again unchanged leaves the workspace as it was, for random exports; `:548` a re-import never overwrites a page edited or a cell changed in the workspace, whatever the export changes; `:213` an unchanged export does nothing and says so.
- `:227` a changed page's body is replaced through the page service; `:245` changed cells are updated, moved rows matched by title, new rows added, rows gone kept; `:320` a page edited here is imported beside it when asked; `:282` a folder of pages sharing front matter is a database, its cells updated later.
- `apps/web/e2e/import.spec.ts:81` an export imported again updates a page open in another member's browser, live; `:112` a page edited here is left alone, its export imported beside it.

## Permissions

- **Who imports:** `apps/server/src/imports/imports.test.ts:333` only members, into places they can add pages; `:236` owners see every import and members their own, and an owner can cancel a member's; `:353` one open import per workspace.
- **The job acts as its member:** `:405` it stops at the next batch when they lose access, keeping what was written; `:514` and when their account is gone.
- **Private imports stay private:** `:205` an import into the member's Private section is seen by nobody else.
- **Attachments go with their pages:** `apps/server/src/attachments/attachments.test.ts:272` an attachment is hidden from anyone who can't read its page; `:148` anything but a PNG, JPEG, GIF or WebP image is a download that can't render; `:173` guests read what is shared with them.
- **Re-imports write as the member, one page at a time:** `reimports.test.ts:427` a body replacement the member can no longer make is refused.

## Speed at size

- `pnpm --filter @workspace/web bench:import` (`apps/web/bench/import.bench.ts`, not in CI): 1,000 pages, 200 images and a 10,000-row CSV through the import screen in under 2 minutes, with another member's typing timed during it and a new device's first sync after. Results in [decision 0064](../decisions/0064-fidelity-and-acceptance.md#timings): about 26 s; typing unaffected; one operation per row for a new device. The first sync is about 0.6 s slower than for the same rows written straight to Postgres, for reasons not yet known (a follow-up in [tasks](../tasks.md)).

## Not code

- **The import check run on at least 10 partner uploads, with their permission:** the partner programme's work, tracked in [tasks](../tasks.md).
