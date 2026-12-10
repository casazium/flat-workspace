# Spike B: row sync — working log

Goal (docs/tasks.md): sync a 10,000-row database to clients with permission scoping and offline edits, with filter and sort under 200 ms on the client. Candidates: Zero and PowerSync.

Code: `spikes/row-sync`. Postgres 17 (logical replication) and the PowerSync service run from its `docker-compose.yml`.

## 1. Licenses (checked 2026-11-22)

- **Zero 1.12:** Apache-2.0 (npm and the rocicorp/mono repository).
- **PowerSync service 1.29.1 and clients:** Apache-2.0. The service moved from FSL, which our policy denies, to Apache-2.0 in service-core 1.28.0; confirmed in its changelog and repository LICENSE.

Both pass the license allowlist.

## 2. Zero dropped: no offline writes

Zero queues writes only while connecting or reconnecting. After about a minute disconnected (`disconnectTimeoutMs`), writes are rejected; reads keep working (zero.rocicorp.dev/docs/connection, "Why Zero Doesn't Support Offline Writes"). Our MVP requires offline edits that queue and merge, so Zero fails a stated requirement for database rows. It was not benchmarked. Zero's current model also routes reads and writes through query and mutation endpoints on our API server; its older permissions system and zero-cache JWT checks are deprecated.

## 3. Harness

- **Fixed world:** workspace `ws-a` with 10,000 rows and members alice and bob; `ws-b` with 2,000 rows and carol only. A row leaking from ws-b to alice or bob is therefore detectable.
- **Reference query:** `openHighPriority` (status todo/doing, priority ≥ 2, due date ascending with nulls last, then position). Every engine result must match it exactly, so a fast but wrong engine fails.
- **Seven scenarios** (`src/scenarios.ts`) behind one engine interface: initial sync, query latency, permission scope, revocation, live update, offline edit, offline conflict. Plus `settle`, which waits for replication to catch up after seeding.
- **A reference in-memory engine** (`src/fake.ts`) with fault switches proves each scenario fails on the bug it targets.
- **Write path** (`src/writes.ts`): clients upload queued PUT, PATCH and DELETE operations. The server verifies the JWT, checks the user is a member of each row's workspace, and applies the batch in one transaction. Constraint violations return 422, so the client drops the write; server errors return 5xx and the client retries.
- **Auth:** HS256 JWTs signed by the backend (`src/jwt.ts`); PowerSync verifies them with the same key.
- **Sync Streams** (`powersync/sync-config.yaml`): a user receives `workspace`, `member` and `db_row` only for workspaces where a `member` row matches the JWT subject.

## 4. Results

PowerSync service 1.29.1 in Docker, `@powersync/node` 1.3.1 using Node's built-in SQLite, Postgres 17, Apple M4 Pro, Node 26. 10 runs per row, after seeding and compacting. The machine was quiet: the load average was about 3, and the run was coordinated with another session's load test, which had skewed an earlier attempt.

| Measure | Median (ms) | p95 (ms) |
| --- | --- | --- |
| Filter + sort view (2,464 result rows, 50 runs) | 6.1 | 6.9 |
| Initial sync, 10,000 rows | 145 | 170 |
| Edit made in Postgres reaches the client | 71 | 73 |
| Offline edit reaches Postgres, from reconnect | 6 | 33 |
| Two offline edits to one row converge, from the second reconnect | 129 | 133 |
| Revocation removes 10,000 rows from the client | 102 | 119 |

All seven scenarios pass against the real service. These failure cases are tested too: a write the server rejects reverts locally; a write during a server outage stays queued until the server recovers; a client with a forged token never syncs; and the write server refuses edits to another workspace and rolls back the whole batch.

**Conflicts:** last writer wins, per field, in the order writes reach the server. Anything smarter is our own code in the write path.

## 5. Findings

1. **Compaction is operationally required.** PowerSync's buckets keep the history of operations until compacted. After a day of reseeding, storage held about 288,000 operations for 12,005 live rows, and a fresh client's initial sync took 1.9–5.5 s. Running the service's `compact` command (about 10 s here) reduced storage to one operation per row, and initial sync to about 145 ms. Production needs compaction on a schedule, and monitoring of the operations-to-rows ratio.
2. **"First sync complete" can lag Postgres.** A client's first sync completes against the service's latest checkpoint, which can be a moment behind the newest writes. Benchmarks and tests wait for replication to settle; product code should treat initial data as eventually consistent.
3. **Revocation waits for queued uploads.** A client with writes stuck in its upload queue doesn't advance to the checkpoint that removes a revoked workspace, so the rows stay on the device until the queue drains. The drained writes are then refused (403), because the user is no longer a member. This matches PowerSync's documented consistency model; a test asserts it. Revocation is therefore not instant for users with pending edits. The security page should say so, as it already does for devices that never reconnect.
4. **One process, many clients: unique database file names.** PowerSync serializes `connect()` by database file name, not full path, so a second client with the same name blocks until the first disconnects. In browsers this is how tabs share one connection; in tests and multi-account desktop apps, names must differ.
5. **Writes must be authorized server-side.** Sync Streams only control reads. The write endpoint checks membership for every operation; without that, any signed-in user could edit any row id they guess.

## 6. Limits of this spike

- Client timings use `@powersync/node` with Node's built-in SQLite, which PowerSync calls test-only. The web client uses SQLite compiled to WebAssembly with different performance. Browser numbers, including a throttled phone-class CPU like Spike A, are in section 7.
- One machine, localhost networking: latency figures exclude real network round trips.
- The workspace and member tables are tiny; per-user bucket counts (PowerSync defaults to 1,000 buckets per connection) haven't been tested at scale. Section 8 tests them.

## 7. The browser client (M2, PR 1, 2026-12-06)

Decision 0006 condition 6: the Node numbers above, measured again with `@powersync/web` in real browsers before M2 relies on them ([m2-sync.md](../design/m2-sync.md), PR 1).

**Harness.** `spikes/row-sync/src/web` is a page built with Vite and served by `vite preview`; `src/bench/browser/bin.ts` drives it with Playwright. Each run uses a fresh browser profile on disk, signs in as alice (10,000 rows in ws-a), and measures:

- opening the local database;
- the first complete sync;
- spike B's reference view, once cold and 20 times warm;
- one local edit, and the time until it has reached Postgres;
- then, in a second page on the same profile with no network, reopening the database and showing the view from the local copy.

Every run checks the row count and an order-sensitive fingerprint of the view against Postgres, so a fast but wrong result fails. The first of 11 runs per configuration warms the caches and isn't counted. As in production plans, the page reaches PowerSync and the write server on its own origin (`/powersync`, `/write`) through the preview server's proxy, and the app's content security policy is sent as a header.

Run it with `docker compose up -d --wait`, `pnpm build`, `CSP_EXTRA="'wasm-unsafe-eval'" pnpm preview`, then `pnpm bench:browser [runs] [cpuThrottle]` in `spikes/row-sync`. Compact first (`docker compose run --rm powersync compact`, then `docker compose up -d --wait`, since the compaction run restarts Postgres) and pass `SKIP_SEED=1`.

**Setup.** Chromium 159 and WebKit 27.2 (Playwright 1.65), `@powersync/web` 2.7.1, PowerSync service 1.29.1, Postgres 17, Apple M4 Pro, localhost. Storage: the default `IDBBatchAtomicVFS` (IndexedDB) and `OPFSCoopSyncVFS` (the origin-private file system), both with SQLite in a worker. Storage was compacted to one operation per row (12,031 operations for 12,000 rows).

**Results, unthrottled** (milliseconds, median and p95 of 10 runs; the warm view is 200 queries):

| Measure | Chromium, IndexedDB | Chromium, OPFS | WebKit, IndexedDB | WebKit, OPFS |
| --- | --- | --- | --- | --- |
| Open the local database (fresh device) | 102 / 108 | 89 / 95 | 91 / 94 | 84 / 88 |
| Initial sync, 10,000 rows | 357 / 492 | 191 / 204 | 517 / 538 | 186 / 191 |
| Filter + sort view, first run (2,464 rows) | 14 / 14 | 11 / 16 | 19 / 19 | 11 / 11 |
| Filter + sort view, warm | 10.5 / 11.5 | 7.7 / 8.9 | 15 / 16 | 9 / 10 |
| Local edit | 4.5 / 6.2 | 3.7 / 4.0 | 9 / 13 | 2 / 3 |
| Local edit reaches Postgres | 19 / 28 | 18 / 21 | 34 / 69 | 17 / 17 |
| Reopen: open the local database | 16 / 17 | 39 / 40 | 73 / 82 | 68 / 72 |
| Reopen: view on screen from the local copy | 58 / 67 | 56 / 58 | 175 / 179 | 87 / 91 |

**Results, Chromium at 4× CPU throttle** (IndexedDB):

| Measure | SQLite in a worker | SQLite on the page |
| --- | --- | --- |
| Open the local database (fresh device) | 115 / 152 | 269 / 282 |
| Initial sync, 10,000 rows | 381 / 396 | 1,292 / 1,303 |
| Filter + sort view, first run | 17 / 19 | 57 / 57 |
| Filter + sort view, warm | 12.8 / 14.5 | 43.7 / 47.2 |
| Local edit | 5.6 / 6.8 | 14.7 / 16.7 |
| Local edit reaches Postgres | 23 / 25 | 38 / 42 |
| Reopen: view on screen from the local copy | 84 / 105 | 296 / 298 |

**Findings**

1. **The 200 ms target holds everywhere,** including the worst case. The view takes 8–15 ms warm and at most 19 ms cold unthrottled, and 44 ms warm, 57 ms cold, with the whole client slowed four times. Decision 0006's "revisit if browser measurements miss 200 ms on phone-class CPUs" doesn't apply.
2. **Chromium's CPU throttle doesn't reach workers.** The same fixed work took 613 ms on the page and 147 ms in a dedicated worker at 4×, and about 147 ms in both unthrottled. So the "in a worker" column above flatters a phone: only the page is slowed. The "on the page" column, with SQLite running on the throttled main thread, is the honest upper bound.
3. **Uncompacted storage makes first sync slow in browsers too.** Before compacting, after the database had been reseeded many times without it, first sync took about 2.7 s in WebKit and 9.6 s (26 s on the page) at 4× throttle; after it, 186–517 ms and 1.3 s. This is finding 1 again, now on the device people use, and it makes scheduled compaction (condition 1) a requirement for first-sync time, not only for storage.
4. **OPFS is faster than IndexedDB,** most of all in WebKit: first sync 186 against 517 ms, and the view on screen from the local copy 87 against 175 ms. It needs SQLite in a worker. Playwright's throwaway WebKit contexts can't open it ("an unknown transient reason"), so the harness uses a profile on disk; whether it works in iOS Safari, an installed iOS app and private browsing has to be checked before the app relies on it (with the iOS install test in `docs/tasks.md`). Until then IndexedDB stays the default, which already meets every target.
5. **The app's content security policy blocks SQLite.** With `default-src 'self'` sent as a header, the worker fails with a WebAssembly CompileError. It needs `script-src 'self' 'wasm-unsafe-eval'`, which allows compiling WebAssembly but not `eval` of strings. A `<meta>` policy alone looked fine at first, because it doesn't reach workers; it does apply to the page, so with SQLite on the page the same error appears. Production sends the policy as a header (Caddy, Coolify), and the `<meta>` policy must allow the same. Recorded in [decision 0017](../decisions/0017-powersync-web-client.md).
6. **Running without a worker needs multi-tab sync off.** With `useWebWorker: false` and Chromium's default multi-tab mode, the shared sync worker asks for a worker-based connection and fails. This only matters for testing.

**Limits.** One machine and localhost, so no network latency: first sync over a real connection adds the time to transfer 10,000 rows. Desktop browser engines, not phones: the throttled page column stands in for a phone CPU, and iOS Safari's storage is untested. One user with 10,000 rows in one workspace; M2's streams for several workspaces and guests are measured in PR 2.

## 8. The write contract and the guest model (M2, PR 2, 2026-12-06)

The plan's write path and guest model ([m2-sync.md](../design/m2-sync.md), "Writes" and "Who can see what"), built in `spikes/row-sync/src/m2` and run against Postgres and the PowerSync service:

- `page`, `page_share`, the derived `guest_page` table and a `write_ledger` (`db/schema.sql`);
- an upload endpoint, `POST /sync/upload` (`server.ts`, `apply.ts`), with:
  - per-operation results;
  - the ledger;
  - a savepoint per operation;
  - the workspace access lock;
  - expiry;
  - `skipped:dependency`;
- the plan's client connector (`connector.ts`) and a Node device using it (`client.ts`);
- Sync Streams for members, guests and Private pages (`powersync/sync-config.yaml`).

`guest_page` is kept up to date by recomputing it for the changed page, or its subtree, and writing only the rows that differ. It also follows role changes and members leaving. The tests check it against the visibility rule written a second time in TypeScript (`oracle.ts`), which shares no SQL with it. One test holds a share open while a move under the shared page is uploaded; with the workspace locks removed, that test fails. The production incremental update and its property tests belong to `packages/access` (PR 4).

Run the tests with `pnpm test`, and the fan-out bench with `node src/bench/m2/bin.ts [guests] [pages]`. The schema and streams changed, so an existing stack needs `docker compose down -v` before `docker compose up -d --wait`.

**What the contract needed, proven**

| Case | Result |
| --- | --- |
| A response lost after commit, once and three times | The retries return `duplicate` with `originalStatus: applied`. The change applies once and the queue drains |
| The same `opId` sent twice at once (two tabs) | One applies and the other waits on the ledger key, then returns `duplicate`. The ledger has one row |
| One local transaction of three writes, the middle one making a cycle | `applied`, `rejected:cycle`, `applied`. The transaction completes and the rejection goes to the "couldn't save" list. The server's state replaces the local move at the next checkpoint |
| Two offline devices each move one page under the other | The later upload is `rejected:cycle`. Both devices converge on the server's tree |
| A removed member reconnects with queued writes | Every write comes back `rejected:not_found` in a 200. The queue drains, and the workspace leaves the device |
| A server error midway through a request | Everything rolls back, ledger included, so the retry applies |

Rejections share one code for "not found", "forbidden" and "the id exists in another workspace". Tests try each thing a guest and a removed member must not do: write to a view-only share, create at the top level, move out of their share, use a Private page, or delete from the trash.

**Findings**

1. **A delete written as `UPDATE page SET _deleted = TRUE, _metadata = ?` reaches the queue as a DELETE that carries the metadata,** with `trackMetadata` on the table (`@powersync/node` 1.3.1 and common 2.5.1). A plain `DELETE` carries none. With `ignoreEmptyUpdates`, an update that changes only `_metadata` is dropped from the queue, so its opId never reaches the server. Nothing in the contract needs one.
2. **Guests can't write through `page`.** A guest's device holds `guest_page` rows, not `page` rows, and PowerSync queues nothing for an update to a row the device doesn't hold. So guests write through their own `guest_page` rows (id `user:page`, with metadata tracked on that table too), and the server turns each into a write to the page. A guest's new page uses the id the server's `guest_page` row will have, so the local row is replaced in place. The plan's "Writes" section gains this.
3. **The workspace access locks are taken up front, in sorted order,** for every workspace an upload touches. Taken as each operation applies, one request writing ws-a then ws-b and another writing ws-b then ws-a could deadlock. Taken up front, the test running exactly that pair applies both. The ledger key is claimed outside the operation's savepoint, so a rejection is recorded, and inside the request's transaction, so a server error leaves no ledger row.
4. **Savepoints cost nothing measurable; round trips cost everything.** 1,000 operations in one request took 10.9 s, about 11 ms each. Inside Postgres, 1,000 updates with a ledger row each took 20 ms in subtransactions and 26 ms without them. The time is about 9 queries per operation, at about 0.9 ms a round trip to Postgres in Docker on macOS. PR 8 loads the pages, roles and guest levels an upload needs in a few queries, not per operation, and measures again on staging's network. Most uploads hold one transaction of a few operations.
5. **A guest's pages sync through one bucket.** A guest with 1,001 shared pages synced them all through the `guest_page` stream and received nothing from `page` or `member`. Removing the share removed the 10 pages under it from the device.
6. **A user's whole data stops at 1,000 parameter-query results** (`PSYNC_S2305`, "Too many parameter query results (limit of 1000)"). With one stream per table, each workspace cost three results, and a user in 500 workspaces received nothing at all. Identical subqueries within one stream count once, so the streams were restructured:
   - one stream for members, whose four queries (workspace, members, database rows, pages) share one subquery;
   - one for guests' workspaces;
   - one for guests' pages;
   - one for Private pages.

   Each workspace now costs one result. 990 workspaces synced in 749 ms, and 1,001 failed. Since going over the limit loses everything, not just the extra workspaces, the server caps memberships per user well below it.
7. **Losing a workspace removes its rows from the device,** whole buckets included. This holds even when the device reconnects with a queue of writes the server then refuses.
8. **Guest fan-out is linear, and it delays everyone's sync.** The bench moves a subtree under a page shared with every guest, then back out. In each run, a member's unrelated edit was committed right after the move, and another member's device was watched for it:

   | Measure | 50 guests, 1,000 pages | 200 guests, 2,000 pages |
   | --- | --- | --- |
   | `guest_page` rows written by the move | 50,000 | 400,000 |
   | Move in: the transaction | 548 ms | 5,448 ms |
   | Move in: every guest's device has every page | 2,980 ms | 24,756 ms |
   | A member's unrelated edit reaches another member | 2,428 ms | 19,236 ms |
   | Move out: the transaction | 42 ms | 585 ms |
   | Move out: the pages leave a guest's device | 1,786 ms | 15,710 ms |
   | Operations added to bucket storage (in, then out) | 50,002, then 50,001 | 400,002, then 400,001 |

   That is about 11 µs per row in the transaction and about 60 µs per row to replicate. PowerSync replicates in commit order, so a large change stalls sync for every user of the service, not only the guests: an unrelated edit, normally about 70 ms (section 4), took 19 s. The plan's caps follow from this:
   - one change may rewrite at most **20,000 `guest_page` rows** in M2, about 0.2 s in the transaction and 1 s of everyone's sync; a larger move or share is refused with a message;
   - a guest may see at most **10,000 pages**, which spike B synced in one bucket in about 145 ms.
9. **Compaction doesn't reclaim churn behind a long-lived row.** After the move in and out, compaction ran for 15.7 s and left all 804,422 operations: each guest's bucket kept 2,000 MOVEs and 2,000 REMOVEs behind the PUT of the shared page, which never changed. Compaction only folds a bucket's history into a CLEAR from the start of the bucket. Rewriting that one row per guest (`UPDATE guest_page SET trashed_at = trashed_at` for the shared page) moved its PUT to the end, and the next compaction took 6 s and left 4,622 operations. So production needs **defragmentation** as well as compaction: a job that rewrites the rows of buckets whose operations far outnumber their rows, then compacts. Clients re-download the rewritten rows. Spike B's finding 1 didn't show this, because reseeding rewrote every row.

**Limits.** One machine, with Postgres and PowerSync in Docker on macOS, so the round-trip times are higher than on a server network. Shares and role changes are applied by server functions under the lock, not by uploads; PR 8 adds `page_share` and membership writes to the endpoint. The formula contract's revision checks, `afterOpId`, and dependencies across requests arrive with M3, and its spike with them. One run per fan-out size.

## 9. The app on the real stack (M2, PR 14d, 2026-12-10)

Section 7 measured `@powersync/web` on a spike page. This measures the app itself, with its own streams, tables, queries and sidebar, against a workspace of 10,000 pages: 100 top-level pages, each holding 99.

**Harness.** `apps/web/bench/rows.bench.ts`, on the end-to-end stack (Postgres, PowerSync, `apps/server`, `apps/sync` and the built app), run with `pnpm --filter @workspace/web bench:rows`. Each run is a new member joining from a fresh browser context, as a new device would. Times are taken in Node, from the action until the page (polled on animation frames) or Postgres (polled every 5 ms) shows its result. Six runs per configuration; the first warms caches and isn't counted. The measures:

- joining from an invite until the sidebar lists all 10,000 pages;
- a rename until the sidebar shows it, and until Postgres has it;
- an edit made on the server until the sidebar shows it;
- reopening the app until all 10,000 are listed, online and (Chromium only) offline;
- removing the member until the sidebar lists none.

**Setup.** As section 7: Chromium 159 and WebKit 27.2 (Playwright 1.65), `@powersync/web` 2.7.1 with `IDBBatchAtomicVFS` and SQLite in a worker, PowerSync 1.29.1, Postgres 17, Apple M4 Pro, localhost. "Chromium 4×" throttles the page's CPU, which doesn't reach the worker (section 7, finding 2).

**Results** (milliseconds, median / p95 of 5 runs):

| Measure | Chromium | Chromium 4× | WebKit |
| --- | --- | --- | --- |
| Join until 10,000 pages are listed | 828 / 839 | 1,273 / 1,297 | 1,452 / 1,676 |
| Rename on screen | 234 / 247 | 493 / 556 | 437 / 444 |
| Rename in Postgres | 244 / 257 | 505 / 566 | 453 / 461 |
| Server edit on screen | 392 / 408 | 470 / 489 | 376 / 492 |
| Reopen until 10,000 are listed | 245 / 364 | 271 / 276 | 678 / 705 |
| Reopen offline until 10,000 are listed | 273 / 283 | 337 / 347 | not measured |
| Removal until none are listed | 248 / 266 | 375 / 398 | 195 / 207 |

**Findings**

1. **The first runs found two failures before any number:** a member of a workspace of more than 1,000 pages or members synced nothing at all, because the share and profile streams joined through tables and PowerSync counts one parameter result per joined row ([decision 0044](../decisions/0044-share-workspace.md)); and, once rows arrived, the sidebar took minutes to change. The second was the device's own queries: on PowerSync's JSON views, each step down a page tree scanned the whole table, 7 s per query on Node at 10,000 pages, and every change reran them. Steps now name the workspace and start from the tree found so far, so SQLite uses the `by_parent` index: 33 ms. Joining went from 125 s to 0.8 s. `apps/web/src/rows/scale.test.ts` checks every recursive query's plan on PowerSync itself, so the slow form fails CI.
2. **Joining is under 1.5 s everywhere,** for 10,000 pages from a fresh device; offline reopen lists them in under 350 ms.
3. **A rename takes 234 ms to show in Chromium and about 440–490 ms in WebKit or throttled,** and reaches Postgres about 10 ms after it shows. Most of that is the sidebar re-rendering 10,000 rows on each change, not SQLite or the network. It is above the 200 ms target used for views, which this measure isn't held to, but a sidebar that renders only what is on screen would cut it. Recorded as a follow-up for M3, whose table view needs virtualized rendering anyway.
4. **WebKit's reopen is slower,** 678 ms against 245 ms, as section 7 found for IndexedDB in WebKit; OPFS was 2× faster there and waits on the iOS checks (decision 0017).

**Limits.** One machine and localhost. Pages, not database rows: M3 measures its table view against the 200 ms filter-and-sort target. WebKit offline reopen isn't measured: offline loading needs the app's service worker, which Playwright's WebKit doesn't run.

## 10. Databases: the write contract's spike (M3, PR 1, 2026-12-10)

The [M3 plan](../design/m3-databases.md)'s storage and writes, built in `spikes/row-sync/src/m3` and run against Postgres and the PowerSync service:

- `database_property`, `formula_definition`, `row_values` and `property_conflicts` (`db/03-m3.sql`, which the tests also run on an existing spike database, so a local stack needn't be recreated);
- the upload endpoint for them (`apply.ts`, on M2's server and ledger), with `rev` checks, `afterOpId` chains, conflicts kept for their author, per-property merging of a row's `cells`, and type checks on every writable cell;
- a Node device (`client.ts`) using M2's connector unchanged;
- the M3 tables in the member stream, with the same subquery, and an author-only stream for conflicts (`powersync/sync-config.yaml`).

Run the tests with `pnpm test`. A local stack whose PowerSync predates these streams needs that service restarted; `POWERSYNC_URL` points the tests at another. The timings are `node src/bench/m3/bin.ts [rows...]`.

**What the contract needed, proven**

| Case | Result |
| --- | --- |
| Two offline devices edit different cells of one row | Both edits survive, on the server and both devices. Each write lists the properties it changed; the object it carries is otherwise stale |
| Two offline devices edit one formula from the same revision | The first upload applies (rev 1); the second is `conflict` with rev 1. Its source is in `property_conflicts`, which syncs to its author only; both devices converge on the winner |
| One device edits a formula twice offline | The second write names the first in `afterOpId`: `applied` rev 1, `applied` rev 2, no conflict, in one request or two |
| A chain whose first edit lost | `conflict`, then `skipped:dependency`; both sources are kept for their author |
| A response lost after commit, twice | The retries return `duplicate` with the original status and rev; the definition's rev is 1 |
| The same request sent twice at once | One applies, one is `duplicate`; one ledger row |
| One local transaction of three writes, the middle one a bad select value | `applied`, `rejected:invalid`, `applied`; the transaction completes, the refusal goes to "couldn't save", and the device takes the server's value back at the next checkpoint |
| A removed member's queued cell edits | `rejected:not_found` in a 200; the queue drains, and the workspace's rows leave the device |

The tests also cover a bad value of each writable type, cells of formula, rollup, relation, deleted and unknown properties, the caps (property 201 and row 50,001 are `rejected:limit`), a non-member, a guest, another workspace's ids, someone else's Private database, a taken id, a changed payload under the same opId, clock skew and expiry. Mutating the merge to apply every key, or removing the revision check, fails them.

**Findings**

1. **The contract holds, with eight amendments** ([decision 0046](../decisions/0046-database-write-contract.md)). The ones the spike found rather than chose:
   - **A new definition arrives with `rev`.** A PowerSync `PUT` carries every column the device wrote, and the device writes `rev = 0` so its first edit has a base; the first run refused every formula a device created. The server now accepts exactly 0.
   - **A chain is per install.** `afterOpId` names a write in the ledger under the same person and install; anything else is `skipped:dependency`.
   - **The ledger is enough for dependencies across requests**, so the contract's separate table of rejected keys isn't needed.
2. **The device finds `afterOpId` in PowerSync's own queue.** `ps_crud.data` holds each queued write's metadata, so the device reads the opId of its latest queued edit of the same formula there; once it uploads, the row leaves the queue and the next edit starts a new chain from the synced `rev`. `ps_crud` is PowerSync's internal table (`@powersync/node` 1.3.1); if its shape changes, a local-only table of pending definition writes does the same job.
3. **10,000 rows of ten properties reach a new device in about 0.3 s, and the 50,000-row cap in about 1.2 s.** Node client and service on this laptop, after compaction, 5 runs each, rows of about 400 bytes of JSON:

   | Rows | Median ms | p95 ms |
   | --- | --- | --- |
   | 10,000 | 295 | 314 |
   | 50,000 | 1,218 | 1,330 |

   So the cap stands. Browser timings, with filtering and sorting, are PR 3's and PR 7's.
4. **Row churn makes everyone's first sync slow until compaction.** Before compacting, a new device took 12 s to sync 100 rows: the spike's tests had truncated and reinserted rows until the workspace's member bucket held 1,097,787 operations, 513 MB, all of which a new device downloads. Compaction took 56 s and brought it to 30 ms. A database's rows share the workspace's bucket with its pages and members, so bulk row writes (an import, a type change converting every row, a large paste) cost every member of the workspace until the next compaction. PR 2 runs the compaction job (M2's, with defragmentation) after bulk row writes, not only on its schedule. A bucket per database would isolate the churn, but each would cost a parameter result per database, against the 1,000 a person may have (section 8, finding 6).

**Limits.** One machine, Node client only, PowerSync and Postgres in Docker. The streams filter database tables by workspace alone, so a Private database's rows reach every member in the spike; PR 2 adds each table's scope and owner columns, as the plan says, and PR 6 tests them. No guests, relations, rollups, type conversions or views yet: those are PR 2 to PR 6.

## 11. A 10,000-row database in the app (M3, PR 7, 2026-12-10)

The M3 plan's target: **a 10,000-row database filters and sorts in under 200 ms**, in the browser on the real stack.

**Harness.** `apps/web/bench/databases.bench.ts`, on the end-to-end stack, run with `pnpm --filter @workspace/web bench:databases`.
- **The data.** A workspace holds two databases, made in Postgres as the server would hold them:
  - **Projects:** 100 rows, with a number property.
  - **Tasks:** 10,000 rows of ten properties: text, number, select, multi-select, date, checkbox, URL, a relation linking each task to a project, a rollup summing the projects' numbers through it, and a formula, `Points * 2 + IF(Done, 1, 0)`.
- **Each run** is a new member joining from a fresh browser. Their first visit waits for the first sync and isn't timed.
- **Timing.** Times are taken in Node, from the action until the page, polled on animation frames, shows its result: the table's row count (`aria-rowcount`) when it equals the expected number of matches, or the row that should sort first heading the table. The expected values are computed from the seed, so a wrong result never stops the clock; a bench with a wrong expected count times out.
- **The measures:**
  - **Open:** reopening Tasks from another database, until all 10,000 rows are counted and the first row's formula and rollup show their values.
  - **Filter by select:** Status is Done, 2,000 rows.
  - **Add a formula filter:** Score > 10,000, on top of the first.
  - **Remove a filter,** then **the last filter**.
  - **Sort by number,** then **by the formula**, descending.
  - **Filter the sorted view.**

**Setup.** As section 9: Chromium and WebKit (Playwright 1.65), PowerSync 1.29.1, Postgres 17, Apple M4 Pro, localhost. "Chromium 4×" throttles the page's CPU.

**Results** (milliseconds, median / p95 of 5 runs, the first of 6 not counted):

| Measure | Chromium | Chromium 4× | WebKit |
| --- | --- | --- | --- |
| Open, 10,000 rows with results | 189 / 193 | 312 / 329 | 185 / 221 |
| Filter by select | 6 / 10 | 35 / 38 | 14 / 16 |
| Add a formula filter | 10 / 10 | 36 / 39 | 15 / 17 |
| Remove a filter | 35 / 37 | 154 / 190 | 44 / 49 |
| Remove the last filter | 29 / 31 | 54 / 132 | 28 / 44 |
| Sort by number | 17 / 19 | 65 / 71 | 24 / 26 |
| Sort by formula | 15 / 16 | 63 / 68 | 22 / 34 |
| Filter the sorted view | 8 / 8 | 39 / 64 | 18 / 23 |

**Findings**

1. **The target is met everywhere.** Every filter and sort shows its result in under 200 ms at the 95th percentile, throttled included: at most 49 ms in WebKit and 37 ms in Chromium.
2. **Formulas aren't what costs time.** Filtering or sorting on the formula takes about as long as on a stored number. The view computes every row's results from the database's data (`computeDatabase`), apart from the filters and sorts (`applyView`), so a change to the view reuses them. So the formula warm pass ([its design](../design/formula-warm-pass.md), stage A) isn't built ([decision 0054](../decisions/0054-database-performance.md)).
3. **Removing a filter is the slowest change,** 154 / 190 ms throttled. It isn't the row count: removing the last filter brings back more rows in less time (54 / 132 ms). Why it costs more hasn't been profiled. It is the measure closest to the target, so it is the one to watch as views gain features.
4. **Opening the database** takes about 190 ms in Chromium and WebKit, and 312 ms throttled. This includes reading 10,000 rows and their 10,000 links from the device's SQLite and evaluating the formula and rollup for every row. The target doesn't cover opening, but a device four times slower is over 200 ms.

**Limits.** One machine and localhost. Chromium's throttle doesn't reach PowerSync's worker, so it understates a slow phone's open time more than its filter and sort times, which run on the page. One view of one database; boards are drawn from the same filtered and sorted rows.
