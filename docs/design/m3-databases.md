# M3 plan: databases v1

Status: **approved (2026-12-10).** The product owner took the recommended answer to every question below; PR 1 is under way.

## Goal

Teams can keep their tracked work in the workspace: a database is a page holding rows, shown as a table or a board, with typed properties, filters and sorts, relations and rollups, and formulas in our OpenFormula-based language. It syncs and works offline like pages do, and the server enforces who sees and changes what.

**Acceptance (from the proposal):** table and board views, all MVP property types, relations, formulas; 10,000 rows filter and sort under 200 ms.

## What already exists

- **Types** (`packages/schema`): the eleven MVP property types (text, number, select, multi-select, date, checkbox, person, URL, relation, formula, rollup), each with a stable random id, a version and a soft delete; `FormulaDefinition`, kept apart from the property so its source can be scoped; `View`, with filters, sorts and a board's group-by property.
- **Formulas** (`packages/formula`): grammar, stored and display forms, and the evaluator (M3a): `evaluate` with dependency graph, cycles, fuel and incremental results; `sortRows`, `groupRows`, `prepareFilter`, rollup aggregates, and the guest gate for formulas. The [semantics](formula-semantics.md) and the [write contract](formula-write-contract.md) are designed; the write contract is **not approved and must be proven by a spike first**.
- **From M2:** rows in Postgres synced by PowerSync streams that cost one parameter result per workspace; writes through `POST /api/sync/upload` with per-operation results, the "couldn't save" list and server-side authorization; page bodies in Yjs; guests, Private sections, read-only links, revocation and purge; the 10,000-row benchmark harness (`apps/web/bench`).

## Scope

In M3:

- Creating a database as a page, anywhere a page can go, including Private sections.
- Rows: add, edit, delete (to the trash), reorder; each row is a page whose body opens on click.
- Properties: all eleven types; add, rename, change type where the values convert, reorder, hide per view, delete (soft, with undo).
- Views: table and board; several per database; filters, sorts, and a board's group by a select property; drag rows between board columns.
- Relations between databases in one workspace, two-way when asked; rollups over them.
- Formulas: editing a formula property's source with the existing display and stored forms; results evaluated on the device.
- Permissions: members see every database outside Private sections; guests see databases shared with them (question 1: database guests only).
- Offline: opened databases work offline, with edits queued and merged like page edits.

Not in M3: calendar, timeline and gallery views; linked databases; automations; row-level comments (M5); CSV import into a database (M4, after this); server-computed formula results for row-only guests.

## Design

### Storage

Following the proposal's data model: a database is a page row plus schema and view rows, and a row is a page row plus its values.

- **`app.page` gains `kind`:** `page`, `database` or `row`. A row's parent is its database. The sidebar lists pages and databases, never rows, so a 10,000-row database doesn't flood it; the database opens to its views.
- **`app.database_property`:** one row per property, holding the `Property` JSON, a position and the database's id.
- **`app.formula_definition`:** one per formula property (`FormulaDefinition`), synced separately so its source can be withheld from those who may not read it.
- **`app.database_view`:** one row per view (`View`), with a position.
- **`app.row_values`:** one row per database row: the row's page id, its database and a `cells` JSONB object keyed by property id (`values` in the first draft, a keyword in both Postgres and SQLite; decision 0046). Typed, indexed columns for filtered properties wait until a measurement asks for them.
- **`app.relation_edge`:** one row per link between two rows through a relation property. A two-way relation's mirror edge is written by the server in the same transaction.

**Every one of these tables carries `workspace_id`, kept by a trigger from its database's page, and the page's `scope` and owner where Private applies.** The streams filter each table on its own columns, never through a join: [decision 0044](../decisions/0044-share-workspace.md) found that a join costs a PowerSync parameter result per joined row, and a member of a workspace past 1,000 joined rows then syncs nothing. A stream test at more than 1,000 rows is part of every PR that adds a stream query.

### Sync

- **Members:** every database table joins the member stream, filtered on the same membership subquery as pages. Rows of databases in Private sections follow the owner-only Private query, by `scope` and owner columns on each table.
- **Guests:** a guest with a share on a database page receives the database, its schema and views, and every row with its values, through rows keyed on the guest alone, as `guest_page` does for pages. Whether a guest can instead be invited to single rows is question 1.
- **Formula sources** reach only those who may read definitions (formula semantics, section 12); guests without that right get each formula property's name and type only.
- **Size:** 10,000 rows of ten properties is 10,000 `row_values` rows, not 100,000 cells: the first sync stays near PR 1's 10,000-row timings. PR 1 measures it at 10,000 and at the cap (question 4).

### Writes

Through the existing upload endpoint and its per-operation results, with these additions:

- **Cell edits merge per property.** A PowerSync `PATCH` of `cells` carries the whole object, so two people editing different cells of one row offline would overwrite each other. The device records which properties it changed in the operation's metadata, and the server applies only those keys (`cells - cleared || set`), each last writer wins (decision 0006, condition 3, per cell rather than per row).
- **Values are checked on the server** against the property's type and options: a select value must be one of its options, a person must be in the workspace, a URL must parse, a number must be finite. A rejected cell goes to "couldn't save" with its reason.
- **Schema edits** (properties, views, formula sources) need edit access to the database. Formula definitions use the write contract's `rev` and `property_conflicts`, so a losing offline edit to a formula is kept for its author, not lost.
- **Relations:** adding or removing an edge on a two-way relation writes or deletes its mirror in the same transaction; an edge is refused unless both rows are in the workspace and the writer can edit the source row.
- **Type changes** convert values on the server in one transaction (text to number, select to multi-select, and so on), and values that don't convert are kept in a per-row `unconverted` map, shown greyed, until the type changes back or someone clears them.

### The client

- **Table view:** virtualized rows and columns, so only what is on screen is in the DOM; frozen title column; inline editors per type; keyboard navigation between cells.
- **Board view:** one column per option of the group-by select, plus "No value"; dragging a card sets the select value; order within a column follows the view's sorts, or the database's manual order.
- **Filters and sorts** run on the device over the local copy, with `prepareFilter` and `sortRows` from `packages/formula`, so formulas and rollups filter and sort like any property, and a view opens offline.
- **Formulas and rollups** are evaluated on the device by `evaluate`, incrementally as cells change, under its fuel limits.
- **Opening a row** opens its page: the body is a Yjs document like any page's, and the properties show above it.

### Performance

The proposal's target: **a 10,000-row database filters and sorts in under 200 ms**, measured in the browser on the real stack, Chromium and WebKit, and on Chromium with a 4× CPU throttle, extending `apps/web/bench`. The formula warm pass ([its design](formula-warm-pass.md), stage A) is built only if the measurement shows formulas are what misses the target.

## Pull requests

Larger than M2's, as agreed (2026-12-10); each leaves the app working and tested.

1. **Spike and measure.** The write contract's spike (a definition table, a lost response, a concurrent retry, a batch with one rejected operation, two offline clients racing on `rev`), per-property merging of `cells`, and first-sync timings for 10,000 rows of ten properties against the real PowerSync. Ends with the write contract approved or amended.
2. **Storage, streams and writes on the server.** *Done: [decision 0047](../decisions/0047-database-storage-and-writes.md).* From PR 1 (spike log, section 10): run compaction after bulk row writes, since a database's rows share the workspace's bucket; give every table its scope and owner columns before Private databases sync. The migrations, triggers and streams above; the upload endpoint's checks for every new table; two-way relations; type conversion; stream tests past 1,000 rows; property tests of the per-property merge against a model.
3. **Table view.** *Done: [decision 0048](../decisions/0048-table-view.md).* Creating a database, the virtualized table, editing every property type, adding and changing properties, rows as pages, offline edits and "couldn't save" for refused cells.
4. **Views.** *Done: [decision 0049](../decisions/0049-views.md).* Several views per database; filters and sorts on every type; the board view with drag between columns; manual order.
5. **Relations, rollups and formulas.** Split in two: 5a, relations, rollups and results in views (*done: [decision 0050](../decisions/0050-relations-and-rollups.md)*); 5b, formulas (*done: [decision 0051](../decisions/0051-formula-editor-and-conflicts.md)*). Relation pickers, two-way relations, rollups, the formula editor with its diagnostics, results in views, and `property_conflicts` for a losing formula edit.
6. **Permissions.** Databases in Private sections; guests on shared databases; revocation purging rows and values; formula sources withheld; the leak-surface tests of formula semantics section 12. Split in three: 6a, the server's streams, writes and caps for guests (*done: [decision 0052](../decisions/0052-database-guests.md)*); 6b, the web app for guests and end-to-end tests (*done*); 6c, "not available" results, `formula_graph_status` and the leak-surface tests (*done: [decision 0053](../decisions/0053-formula-graph-status.md)*).
7. **Acceptance.** The 10,000-row timings, end-to-end tests in both browsers, the demo script, the acceptance list, and the security page updated for databases. *Done: the timings meet the target everywhere, so the formula warm pass isn't built ([decision 0054](../decisions/0054-database-performance.md), [spike log, section 11](../spikes/spike-b-row-sync.md)); [the demo script](../demos/m3-databases.md), [the acceptance list](m3-acceptance.md) and [the security page](../security.md).*

## Risks

- **Row volume on devices.** A workspace with many large databases is many rows on every member's device. The cap (question 4) and the measurement in PR 1 decide whether databases need opening on demand before the beta.
- **Per-property merge relies on metadata the device writes.** A device that sends a `cells` patch without its property list is refused, not guessed at, and the tests cover it.
- **Formula cost in views.** `evaluate` is bounded by fuel per cell, but 10,000 rows of several formulas may still miss 200 ms on a throttled phone. The warm pass is the planned fix, if measured.
- **Board drag on touch screens** is new interaction code; it gets its own end-to-end test on a phone-sized viewport.
- **Seven pull requests.** If M3 runs long, the board view's drag and manual order go first; filters, sorts and both views stay.

## Questions for the product owner

Answered 2026-12-10: the recommendation, in all five.

1. **Guests and databases.** Recommended: a guest shared on a database sees all of it, rows and formulas included ("database guest"); inviting a guest to single rows ("row-only guest", where formula and rollup results are hidden) waits until after the beta. Alternative: both in M3.
2. **Rows in the trash.** Recommended: a deleted row goes to the trash like a page and can be restored with its values and relations. Alternative: rows are deleted for good, with undo only.
3. **Manual row order.** Recommended: one manual order per database, which every view without sorts follows. Alternative: a manual order per view, which costs a row per row per view.
4. **Limits.** Recommended: at most 50,000 rows per database, 200 properties per database and 50 views; past them the app refuses with a clear message. PR 1's measurement may lower the row cap.
5. **Board grouping.** Recommended: by a select property only in M3. Alternatives: also by multi-select, person or checkbox.
