# 0020: The write endpoint applies uploads in memory, with an unpartitioned ledger

- Status: accepted
- Date: 2026-12-07
- Amended by: [0187](0187-saves-read-only-what-they-need.md) (2026-12-29): most uploads read only the pages they need, and set one savepoint before deciding; [0190](0190-changes-read-what-is-under-a-page.md) (2026-12-30): so do those that reach the pages under one
- Evidence: `apps/server/src/upload/` and its tests (M2 PR 8a); the timing below, from `apply.test.ts`; `spikes/row-sync/src/m2/apply.ts`, which this replaces

## Context

The M2 plan ([m2-sync.md](../design/m2-sync.md), "Writes") gives the write endpoint a savepoint per operation and a ledger partitioned by date. It also says that round trips, about 9 queries per operation in the spike, are the upload's cost, and asks for an upload that loads what it needs "in a few queries, not per operation".

The spike's endpoint checks permission in SQL, one operation at a time. `packages/access` (PR 4) decides the same questions in TypeScript, and is what `apps/sync` and the property test use. Two definitions of the same rules would drift.

## Decision

1. **Under the workspaces' access locks, the endpoint loads every row access depends on in those workspaces** (pages, memberships and shares) in three queries. Each operation is then checked by `authorize` and applied by `applyChange` from `packages/access`, in memory. The guest rows of the pages a change affects are read once per page per upload, and recomputed with `guestRowsFor` and `guestUpdate`.
2. **The result is written back at the end in a fixed number of statements:** one bulk delete, insert and update for pages, one each for guest rows, the notices to `apps/sync`, and one update of the ledger. An upload of one operation and one of 200 make the same number of queries (11 or fewer, a test holds it; 13 since PR 8b loads links, [decision 0021](0021-shares-and-members-writes.md)).
3. **No savepoints.** A refused operation is undone in memory, so nothing of it reaches the database, and an operation that is applied always writes valid rows. A database error is a server fault: the whole transaction rolls back, the ledger with it, and the client retries.
4. **The ledger isn't partitioned.** A partitioned table's unique key must include the partition key, so a retry on another day than the first try wouldn't collide with it, and would apply twice. A single table keyed by `(user_id, install_id, op_id)` makes every retry collide. Entries older than 90 days are deleted in batches at server start and daily. Partition when the table's size calls for it, by a key every retry repeats.
5. **A body over the endpoint's 1,000,000 bytes is answered 413**, as Fastify reports it, not 400. The client handles it as it handles 400: a few retries, then "couldn't save".

## Consequences

- One definition of the rules. A change to `packages/access` changes the endpoint, the sync service and the property test together.
- The cost moves from round trips to memory and CPU: each upload holds its workspaces' rows, and each operation rebuilds the view's indexes. On this machine, 1,000 operations on a 10,000-page workspace take about 0.7 s in all. Rebuilding is linear in the workspace's size, so a 50,000-page workspace costs about five times as much per operation. If partners' workspaces get that large, make the view incremental in `packages/access`.
- **Addendum (M2 PR 11d, #43).** Under load, a cold CI run took 22.9 s for those 1,000 operations, against the test's 20 s limit. A profile showed 80% of the time in `applyChange`, copying the whole page map for every operation. A change now keeps only the pages it touches, over the map before it (`PageMap` in `packages/access`), and makes a full copy once those reach an eighth of the map. A change to a title, icon or sort key keeps the view's indexes too (`viewAfter`). The same upload takes about 0.1 s locally instead of 0.6 s. Every other change still builds the view again, so the per-operation cost above still holds for moves, trashes, shares and creates.
- The workspaces an upload touches are those of the pages it names in which its writer is a current member. A page elsewhere is never loaded and is "not found", the same as one that doesn't exist. An id in use where the writer can't see it is "not found" too, so a refusal never reveals that a page exists.
- The guest-row cap (20,000) counts across a whole upload, not per change, since it limits what one transaction makes PowerSync replicate.
