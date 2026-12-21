# 0119: Importing a workspace export

Status: accepted, 20 December 2026

## Context

An export from this product ([decision 0116](0116-workspace-export-format.md)) holds more than Markdown and CSV can: databases with relations, rollups and formulas, views, comments with their anchors, and Private pages. The import job wrote pages, bodies, files and tables from open formats ([docs/design/workspace-export.md](../design/workspace-export.md), "Importing it back"). This record covers what the job does with the rest, and where our tables can't hold the export as it is.

## Decision

- **Recognised before anything else.** An upload whose `workspace.yaml` (at the top or under one folder, in a folder or a ZIP) says `format: flat-workspace-export` is read on its own path. One this app can't read, such as a newer version, fails with the reader's reason; it is never read as loose Markdown. A `workspace.yaml` of any other kind is an ordinary file.
- **Always new.** Every page, property, view, edge, thread, comment and file gets a new id derived from the job, so an archive can't name anything already in the destination and importing twice gives two copies. There is no re-import for this format.
- **Written as the importer, through the same checks as their edits.** Pages, bodies and files as before. Databases as template copies write them: properties (relations after the rest, rollups after formulas), formulas, cells, edges (the server writes the mirrors), then views.
- **A property the export had deleted** is made, then deleted in the last batch, as a member would: the server makes no property already deleted. It is then like any property a member deleted.
- **A formula an admin had turned off stays off.** No operation turns one off, so the job sets it in the same transaction as the operation that makes it. Turning a formula off only stops it being evaluated.
- **A relation, or a rollup over one, that would link a Private page with a workspace one is left out**, with its filters and sorts, and the result says so ([decision 0117](0117-relations-and-moves-between-sections.md)).
- **Private pages go into the importer's Private section**, whatever the destination. A Private destination takes everything.
- **Comments are written by the importer, and say who wrote them.** Each reply's first line is its author's name and when they wrote it, in UTC. A reply too long for that line is cut, ending in "…". Threads keep their anchors, which are encoded again against the new body from their offsets, and stay resolved if they were. A thread on a page as a whole is on its first block, since a thread in our tables is always on a block. Caps are 2,000 threads a page and 500 comments a thread, oldest kept, with what's left out named.
- **Pages within each section.** A page marked Private under a workspace parent goes to the importer's Private section instead; a page under a Private parent is Private.
- **A link held on both sides of a two-way relation is written once**: the server writes the other side.
- **A formula or view naming a property left out:** the formula comes back empty and a board grouped by it is left out, both noted; filters, sorts and hidden columns lose it.
- **Threads and replies over the caps** are left out newest first. A page's threads go in batches after the page's own, each thread whole; the writer anchors them in the body as stored.
- **Written in order.** A page's threads, and a thread's comments, are written in one transaction and share a time; the app shows them by time, then id. Their ids are derived from their order in the export, oldest first, so they show as they were written.
- **Nobody is notified.** Comments written by this import make no in-app items, email or Slack messages. Mentions in its pages notify nobody either, as for any import: pages are written as stored bodies, not edits.
- **People.** A mention, a person cell or a filter keeps someone who is a member of the destination under the same id. Anyone else becomes their name, as text, or is left out of a cell.
- **Fidelity is scored by comparing two exports** (`packages/import/src/fidelity/ours.ts`). Pages are matched by their place, files by page and name, and properties by position. Everything else is compared after moving the first export to the second's ids with the importer's own mapping. Weights are 1 per block, 5 per column type and view, and 10 per relation, rollup and formula.

## Consequences

- An export imported, exported, imported and exported again is the same apart from ids; a test does that through Postgres. Going into Postgres, a thread on a page as a whole becomes a thread on its first block: that thread and its reply are the one loss the test expects.
- Comment authors aren't kept as accounts: an imported reply is the importer's, and its text names its author. Nobody can be impersonated by an archive, and nobody is told of a comment they didn't see written.
- When pages, comments and rows were made isn't kept: they're dated by the import. The comparison leaves those times out.
- A big export is written in many batches. One refused operation fails the import, keeping the batches already written, as for any import.
- `weightOf` gives views, relations, rollups and formulas their weights. No other format has those constructs, so their scores don't change.
