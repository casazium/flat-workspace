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
- The workspace and member tables are tiny; per-user bucket counts (PowerSync defaults to 1,000 buckets per connection) haven't been tested at scale.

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
