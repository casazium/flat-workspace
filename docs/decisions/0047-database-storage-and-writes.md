# 0047: Databases in Postgres, their streams, and their writes

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 2. Migration `0015_databases.sql` and `packages/db/src/databases.test.ts`; `packages/access/src/kinds.test.ts`; `apps/server/src/upload/databases.ts`, `cells.ts` and their tests (`databases.test.ts`, `cells.test.ts`, `merge.test.ts`); `apps/server/src/powersync-databases.test.ts` against the PowerSync service; `compaction.ts` and `deploy/staging/powersync.sh`.

## Context

[The M3 plan](../design/m3-databases.md) puts a database's rows in Postgres and the relational sync engine, never in Yjs. [Decision 0046](0046-database-write-contract.md) settled the write contract in a spike. PR 2 builds the product's storage, streams and writes on it. Three findings from M2 and PR 1 shape it:

- A stream that filters through a join costs one PowerSync parameter result per joined row. Past 1,000 the person gets nothing ([decision 0044](0044-share-workspace.md)).
- A database's rows share their workspace's bucket, behind the workspace's own row. So their churn is stuck until defragmented, and a fresh device downloads all of it: 12 s for a first sync in PR 1, 30 ms once compacted ([spike log, section 10](../spikes/spike-b-row-sync.md)).
- The upload endpoint decides access in memory with `packages/access`, and writes the result once at the end ([decision 0027](0027-writes-through-the-queue.md)).

## Decision

**Storage.**
- `app.page` gets a `kind`: `page`, `database` or `row`. It is fixed when the page is made, and a trigger refuses any change.
- In `packages/access`:
  - a row's parent is a database;
  - a database holds rows only;
  - a row never moves out of its database or into another section;
  - guests make neither databases nor rows until M3 PR 6.
- `packages/access` counts rows where they are made: 50,000 per database, trashed ones included, since they come back.
- Six tables hold the rest: `database_property`, `formula_definition`, `database_view`, `row_values` (`cells` and `unconverted`), `relation_edge` and `property_conflicts`.
- Each of the first five carries its database's `workspace_id`, `scope`, `owner_id` and `owner_removed`. A trigger copies them from the database's page, whatever the writer sent, and another updates them when the database moves, changes owner, or its owner leaves.
- Values and edges must belong to rows of the right database, also enforced by triggers.
- There are no foreign keys to anything a device writes out of order. Each upload writes pages before the database operations that name them.

**Streams.**
- Members get each table filtered on its own `scope = 'workspace'` and `workspace_id`, with the same membership subquery as pages. A workspace still costs one parameter result however many rows it has; the stream test syncs 1,200 rows and 1,200 edges.
- Owners get their Private databases' tables in `own_rows`, filtered on `scope`, `owner_id` and `owner_removed`.
- Authors get their own `property_conflicts`.
- Guests get none of it until M3 PR 6, even with a share on the database.
- Devices declare every table and `page.kind` (`apps/web/src/rows/schema.ts`), tracking metadata on each, since each is written on the device.

**Writes.** These go through the existing upload endpoint.
- Page operations are applied in memory, as before.
- Before each database operation, the page changes so far are written out, so a database or row made earlier in the same upload is in Postgres. Each database operation then runs in a savepoint: a refusal, or a value Postgres refuses, rolls back that operation alone.
- An upload with no database operations still writes once, so its query count is unchanged.
- Each table's checks:
  - **Properties:**
    - a valid name;
    - their own id;
    - at most 200 live per database;
    - a relation only to a database in the same workspace and section;
    - deleted softly through `deletedAt`, never by DELETE.
  - **Formula definitions** follow decision 0046.
  - **Views:**
    - their own id and database;
    - name only that database's properties;
    - a board groups by a select;
    - at most 50 per database.
  - **Row values:**
    - only for a row of that database;
    - each cell checked against its property's type and options (`cells.ts`);
    - an edit applies the cells in its `props`;
    - writing a cell drops what a type change set aside for it.
  - **A row's values** go with its page: a DELETE of `row_values` is refused.
  - **Conflicts** can only be dismissed, by their author.
- **Two-way relations.** A relation property may name its `backlinkPropertyId` on the target database. When both properties name each other, adding an edge also adds its mirror in the same transaction, and removing either removes both. The mirror's id is derived from the edge's, so a retry finds the same one. Until both properties exist, edges go one way.
- **Type changes** convert every row's cell in one statement, through text, with select options carried by id and then by name.
  - A value that doesn't convert moves to the row's `unconverted` map, with the property it was valid for.
  - One already there comes back when it converts again, so changing the type back restores it.
  - Changes to or from formula, rollup and relation are refused until M3 PR 5, because edges and computed values don't convert.
  - A select's options changing converts its cells too.

**Compaction after bulk writes.**
- The upload route counts each upload's applied writes to databases and rows.
- Past 1,000 since the last run, the server defragments five minutes later, which folds the churn stuck behind the workspace's row, and then asks for a compaction.
- PowerSync's compactor stays in its own image, so the request is a file on a volume the two share (`COMPACT_REQUEST_FILE`). `powersync.sh nightly-compact` checks it each minute and compacts when it is newer than its last run, besides the nightly run.

## Alternatives

- **Joining the tables to `page` in the streams.** One parameter result per database page, and per row for `row_values`. A workspace with 1,000 rows would sync nothing.
- **Applying database operations in memory, like pages.** That would need a copy of every property, view and row's cells in `packages/access`, which decides access, not values. Savepoints cost a round trip each, but only in uploads that write databases.
- **Converting type changes on the device.** Devices hold different copies offline. The server converts once, in one transaction, and every device receives the result.
- **Calling the compactor from the server.** Its code is under a license our policy denies, so it runs in PowerSync's own image. A shared file is the smallest signal between the two containers that needs no new port, credential or database access.

## Consequences

- The table checks are refusals with reasons. M3 PR 3's "couldn't save" list shows them as they are.
- A type change rewrites every row of its database in one statement: 50,000 rows at the cap, which PR 7's timings cover.
- Guests with a share on a database see its row pages (as `guest_page` rows) but none of its properties or values until PR 6.
- The shared Postgres has migration 0015 and a new publication list. Each deployment's `powersync-setup` migrates before PowerSync starts, as for 0013 and 0014.
- Tests checked by mutation:
  - merging every key instead of `props`;
  - no mirror edge;
  - no write-out before a database operation;
  - no revision check;
  - guests allowed;
  - no restore from `unconverted`;
  - skipping a whole row after one failed cell;
  - no skip at all;
  - no compactor guard;
  - re-arming the bulk timer while one is pending.

  Each was caught by at least one test. The property test of the merge runs 100 sequences of edits from two devices against a model.
