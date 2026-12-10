# 0050: Relations, rollups and computed cells on the device

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 5a.
  - `packages/schema/src/title.ts` (`titlePropertyId`) and its tests.
  - `apps/web/src/rows/databases.ts`: `addRelation`, `addRollup`, `link` and `unlink`, related databases and edges in `database()`, and `databases()`. Tested on PowerSync's real upload queue in `databases.relations.test.ts`.
  - `apps/web/src/database/`: `computed.ts`, `RelationPicker.tsx`, `NewProperty.tsx`, and the changes to `views.ts`, `Cell.tsx`, `DatabaseTable.tsx`, `RowProperties.tsx` and `ViewControls.tsx`. Tested in `computed.test.ts`, `relations.test.tsx` and `ViewControls.test.tsx`.
  - `apps/web/e2e/relations.spec.ts`, on the whole stack in Chromium and WebKit.

## Context

The [M3 plan](../design/m3-databases.md), step 5, asks for relation pickers, two-way relations, rollups, the formula editor, results in views, and `property_conflicts` for a losing formula edit. The server's half was built in PR 2 ([decision 0047](0047-database-storage-and-writes.md)):
- relations stay within a workspace's section;
- the server writes and removes a two-way relation's mirror edge itself;
- relation, formula and rollup types can't be changed.

The evaluator in `packages/formula` computes formulas and rollups from a schema snapshot and a row source, with no I/O ([formula semantics](../design/formula-semantics.md)).

The step is split in two pull requests:
- **5a** (this decision): relations, rollups, and computed results in cells and views.
- **5b**: the formula editor, its diagnostics, and formula edit conflicts.

## Decision

**A database's name column has a property id.**
- The evaluator reads a row's name through the database's `titlePropertyId`, which must be a property in the snapshot.
- Rows keep their name on the page, not in `cells`. So the id is derived from the database's id: `p_` and 22 characters of a 128-bit hash (`titlePropertyId` in `packages/schema/title`).
- Every client and the server compute the same id, and nothing stores it except a rollup's `targetPropertyId`, so a rollup can list related rows' names.
- The snapshot gives the evaluator a text property named "Name" with that id.

**Computed cells are evaluated on the device.**
- `computeDatabase` evaluates every formula and rollup of the open database, over it and every database its live relations reach.
  - `database()` reads those related databases once each, breadth first.
  - Person cells are read as display names, as formulas read them.
  - Dates are read in UTC, as views read them (decision 0049).
- Each read of the database evaluates everything again. The evaluator's incremental pass (`previous` and `dirty`) waits for PR 7's 10,000-row timings, which decide whether it is needed.
- If the evaluator refuses its input, every computed cell is left empty rather than the page broken.
- The table, the board and a row's page get the results through a React context. A cell in a state shows it in words: "Calculating…", "Needs a newer app" or "Not available". An error shows its code, with the reason in its tooltip.

**Links are written one way; the server mirrors them.**
- `link` writes one `relation_edge` with only the columns the server takes: database, relation, and the two rows.
  - It refuses a relation that is deleted or not on the device, a row that isn't on the device, a trashed target, and a target in another database.
  - Linking rows that are already linked writes nothing.
- `unlink` deletes with `_deleted` and `_metadata`, so the delete carries its opId. A plain `DELETE` has none, and the uploader sets it aside unsent. PR 4's view delete had that bug; it is fixed in the same branch, and the test double now refuses a plain `DELETE`.
- The device doesn't write mirror edges. Once the server's mirror syncs back, the other database shows the link.
  - Mirror ids are hashes, so the other side lists its links in an order of their own.

**Relations and rollups are made in a "New property" panel.**
- "Add a property" now opens a panel with a name and a type, instead of adding a text property at once.
- **A relation** names the database it links to. The list holds the live databases in the same workspace section, this one included, with another database chosen by default.
  - It may also show the links on the other database. That is on by default, under the other database's name.
  - Both properties are written in one transaction, each naming the other as `backlinkPropertyId`.
  - The mirror's name is checked against the other database's live property names, which `databases()` reads with the list.
- **A rollup** names a relation, what to read on the related rows (their name or any live property), and how to sum it up: every value, a count, a sum, an average, the smallest or the largest.
- A relation, formula or rollup keeps its type. The property menu says so, and the server refuses a change (decision 0047).

**The relation picker.**
- A dialog listing the target database's rows, each with a checkbox that links or unlinks it at once.
- Linked rows come first, in their links' order.
- A search ignores case and accents.
- It lists at most 50 rows and says how many more a search would find.
- It opens on a double click, on Enter, or on typing, which starts the search. It opens the same way from a row's page.

**Filters and sorts.**
- Every live property can be filtered and sorted.
- **Relations** offer "has", "doesn't have", "is empty" and "is not empty". The value is one of the target's rows. The semantics' rules apply: "doesn't have" matches a row with no links.
- **Formulas and rollups** offer every comparison. The value is a number when it reads as one, and text otherwise. Each row's result decides how it compares (formula semantics, section 7).
- If any row's result is in a state, the filter isn't applied, and the view says it waits for every result. A view never filters part of a column.
- A sort puts a result in a state where an empty value goes.

## Consequences

- An open database evaluates its computed cells on every change to it or to a database it reaches. PR 7 measures this at 10,000 rows.
- A database that relates to many large ones reads them all when it opens.
- 5b adds formulas: creating one, its editor and diagnostics, `baseRev` and `afterOpId` on edits, and `property_conflicts`. A formula defined elsewhere already shows its result here.
- Rollup settings can't be changed after creation yet: a rollup is deleted and made again. Changing them waits for a later pull request.
