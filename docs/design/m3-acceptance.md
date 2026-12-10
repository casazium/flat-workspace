# M3 acceptance: which tests show each item

Each acceptance item from [the M3 plan](m3-databases.md), with the tests that show it. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit against all four services and Postgres in CI. The others run against Postgres and, where they say so, the real PowerSync service. Line numbers are where each test starts, as of M3 PR 7.

## Table and board views

- `e2e/databases.spec.ts:14` a table made in the sidebar reaches the server and another member, cells and new options included; opening a row shows its properties above its page.
- `e2e/databases.spec.ts:63` rows and cells made offline reach the server, in order, when the network returns; `:41` a cell edit the server refuses is listed under "Couldn't save" with its reason.
- `e2e/views.spec.ts:90` a card dragged to another column sets its value on the server and on another member's board; `:168` on a phone, a long press lifts a card and a drag drops it in another column.
- `e2e/views.spec.ts:116` a view's filters and sorts reach another member; `:147` a change to a view deleted meanwhile is listed under "Couldn't save".
- `src/database/DatabaseTable.test.tsx:37` the table draws only the rows in view of 10,000.
- `src/database/DatabaseBoard.test.tsx:57` cards move between columns from the keyboard; `:167` a viewer opens cards but can't move or add them.
- `apps/server/src/upload/databases.test.ts:220` views and a board grouped by a select are written and checked on the server.

## All MVP property types

- `src/database/DatabaseTable.test.tsx:52` each type is edited from the keyboard, and one cell edit is queued naming its property.
- `src/database/cells.test.ts:39` typed text is read as each type's value, and the server's check takes every one.
- `src/database/views.test.ts:44` every type a person edits filters, and the row's name; `src/database/ViewControls.test.tsx:56` each sort's directions are labelled by its type.
- `packages/schema/src/cells.test.ts:43` a value of every type is taken; `:127` a wrong value of every type is refused, naming the property.
- `apps/server/src/upload/databases.test.ts:206` a type change converts every row's cells and brings set-aside values back when it changes back; `:291` values of the wrong type are refused; `:129` two people's edits to different cells of one row both survive.

## Relations and rollups

- `e2e/relations.spec.ts:16` a two-way relation's links show on both databases, and a rollup counts them for another member; `:73` a two-way relation from a database to itself; `:57` Private databases aren't offered as a relation's target.
- `apps/server/src/upload/databases.test.ts:183` the server writes a two-way relation's mirror with each edge and removes it with the edge; `:326` edges to another database's rows, across sections, or twice, are refused.

## Formulas

- `e2e/formulas.spec.ts:49` a formula typed by name is stored by id and computed for another member; `:67` of two edits made at once, the second keeps theirs; `:109` a renamed property keeps its formula working.
- `apps/server/src/upload/databases.test.ts:141` a formula's definition is written at rev 0, advanced, and a losing source is kept for its author; `:496` a retry is answered from the ledger.
- `packages/formula`: the evaluator's own suites (3,565 tests), [decision 0051](../decisions/0051-formula-editor-and-conflicts.md) for the editor.

## Permissions

- **Private databases:** `apps/server/src/powersync-databases.test.ts:161` an owner gets their Private database; `:187` nobody else gets it; `:283` its tables leave the owner's device when they are removed; `apps/server/src/upload/databases.test.ts:250` writes to another member's Private database are refused as if it didn't exist.
- **Database guests:** `apps/server/src/powersync-databases.test.ts:169` a guest gets the database shared with them, whole; `:197` nothing of a database not shared with them; `:242` links between two databases once both are shared. `e2e/database-guests.spec.ts:36` a guest with edit access adds a row and changes a cell; `:61` with view access they can change neither; `:129` stopping the share takes the database and its rows off their open app.
- **Leak surfaces** (formula semantics, section 12; [decision 0053](../decisions/0053-formula-graph-status.md)): `packages/formula/src/eval/guests.test.ts:105` a guest's results equal a member's over the guest's read set, cell for cell; `:112` what a guest can't read is omitted. `src/database/computed.test.ts:59` the same through the web app. `e2e/database-guests.spec.ts:92` a rollup of a database the guest can't read counts none of its rows, until it is shared too.

## 10,000 rows filter and sort in under 200 ms

`apps/web/bench/databases.bench.ts`, run by hand, not in CI: every filter and sort shows its result within 190 ms at the 95th percentile in Chromium, WebKit and Chromium with a 4× CPU throttle ([spike log, section 11](../spikes/spike-b-row-sync.md); [decision 0054](../decisions/0054-database-performance.md)). `apps/server/src/powersync-databases.test.ts:213` and `:264`: databases of more than 1,000 rows sync to members and guests.
