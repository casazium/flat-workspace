# 0052: Guests on shared databases, on the server

- Status: accepted; [decision 0201](0201-room-for-every-cap.md) corrects what a database costs and caps relations
- Date: 2026-12-10
- Evidence: M3 PR 6a.
  - `packages/db/migrations/0016_database_guests.sql`, tested in `packages/db/src/database-guests.test.ts`.
  - `powersync/sync-config.yaml` (stream `guest_databases`; conflicts gated on access), tested against the real service in `apps/server/src/powersync-databases.test.ts`, including a 1,200-row database shared with a guest.
  - `packages/access`: `guest.ts` (no guest rows for database rows; `MAX_DATABASES_PER_GUEST`), `oracle.ts`, `changes.ts` (guests make databases and rows; no share on a single row). Tested in `guest.test.ts` and `kinds.test.ts`.
  - `apps/server/src/upload/`: guests write databases they can edit (`databases.ts`); the upload counts a guest's databases (`apply.ts`, `guests.ts`, `store.ts`). Tested in `databases.test.ts`.
- Evidence: M3 PR 6b, the web app.
  - `apps/web/src/rows/databases.ts` (`DATABASE_PAGES`), `queries.ts` and `schema.ts`: a guest's database pages, from their own rows. Tested in `databases.test.ts`.
  - `apps/web/src/workspace/Workspace.tsx`: guests open shared databases as tables and edit those shared to edit. Tested in `Workspace.database.test.tsx`.
  - `apps/web/e2e/database-guests.spec.ts`: a guest edits a shared database, a viewer can't, and stopping the share takes it off the guest's open app.

## Context

The [M3 plan](../design/m3-databases.md), step 6, asks for guests on shared databases, revocation purging rows and values, formula sources withheld from those who may not read them, and the leak-surface tests of [formula semantics](../design/formula-semantics.md), section 12. Question 1 was answered: a guest shared on a database sees all of it ("database guest"); guests invited to single rows wait until after the beta.

Before this, guests got a shared database's rows as guest rows (`guest_page`), one each, and none of its properties or values ([decision 0047](0047-database-storage-and-writes.md)). A guest may have at most 10,000 guest rows, and one change may write at most 20,000, so sharing a database of more than 10,000 rows would have been refused.

Step 6 is split in three pull requests:
- **6a**, this one: the server. Streams, writes and caps.
- **6b**: the web app for guests, and end-to-end tests.
- **6c**: "not available" for results a guest can't compute, the server's `formula_graph_status`, and the leak-surface tests.

## Decision

1. **A guest gets a shared database whole, keyed on its id.** A stream, `guest_databases`, sends a guest the row pages, properties, formula definitions, views and values of every database in their guest rows. Each table filters on its own `database_id` (a row page on its `parent_id`), through a subquery on the guest's own rows of kind `database`. A database costs a guest one PowerSync parameter result, however many rows it has.
2. **Guest rows hold no database rows.** `guestRowsFor` and the oracle skip pages of kind `row`; migration 0016 deletes those already stored. A page under a row still gets a guest row. Guest rows gain the page's `kind`, copied by a trigger, so the streams can pick out databases.
3. **A guest sees at most 200 databases.** Each is a parameter result, of PowerSync's 1,000 per person. A change that would take a guest past 200 is refused, like the 10,000-page cap; one that doesn't add to a guest over it is not.
4. **Links reach a guest only between databases they can read.** `guest_relation` holds, per guest, each relation property whose database and target database they both read. Triggers keep it current when a guest gains or loses a database and when a relation property is made, retargeted or deleted. Links stream through it, by `property_id`. Filtering links on both databases' ids instead would make a bucket for every pair of a guest's databases.
5. **Formula sources go to database guests.** They may read definitions (formula semantics, section 12). Row-only guests, who may not, come after the beta.
6. **A lost formula edit reaches its author only while they can read the database.** `property_conflicts` carries its database, section and owner, copied by triggers like the other tables. Members get theirs with the member stream, owners theirs in their Private section, guests theirs with `guest_databases`. Losing access takes them off the device. The rows stay in Postgres until their age limit, and come back if access does.
7. **Guests change databases they can edit.** An edit share lets a guest change cells, add rows, properties, views and formulas, and link rows, like a member. A relation, a link, or an unlink must name rows and databases they can read; one they can't is "not found".
8. **The web app reads a guest's database pages from their own rows.** A guest holds a shared database's page as their guest row, and its row pages in `page`, as members do. The database queries read database pages from both (`DATABASE_PAGES`), a page row first; a guest's are always in the workspace section. A guest may edit a database, and its rows and their properties, when their guest row for the database is shared to edit.
9. **A row isn't shared on its own.** A share on a row page is refused ("share the row's database instead"). Removing one is allowed, so a share made earlier can go.

## Consequences

- Revocation is the streams' job: a removed share, a removed member or a database moved into Private stops matching, and PowerSync takes the rows off the device. The streams test checks a revoked share takes the database, its rows, its links and the guest's conflicts away, and leaves another shared database.
- A guest's parameter results are their workspaces, their databases (at most 200) and their relations across them. Relations aren't capped on their own: a guest whose databases hold more than about 600 relation properties between them would get nothing at all (PSYNC_S2305). M3's acceptance timings (step 7) measure a realistic worst case.
- A guest's open row is editable through its database's guest row; no other page gains edit from it.

## Alternatives considered

- **Guest rows for database rows, as before.** A row per row per guest: a 50,000-row database shared with ten guests is 500,000 rows, past both caps.
- **Links filtered on both databases' ids.** One query with two subqueries: PowerSync makes a bucket per pair, so 200 databases would be 40,000 buckets.
- **Deleting a guest's conflicts when they lose access.** Every share, role and move would need to find them. Gating the stream does the same for the device, and an author who gets access back gets their lost edit back.
