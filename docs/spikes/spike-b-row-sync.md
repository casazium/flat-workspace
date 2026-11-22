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

- Client timings use `@powersync/node` with Node's built-in SQLite, which PowerSync calls test-only. The web client uses SQLite compiled to WebAssembly with different performance. Browser numbers, including a throttled phone-class CPU like Spike A, are an M2 task.
- One machine, localhost networking: latency figures exclude real network round trips.
- The workspace and member tables are tiny; per-user bucket counts (PowerSync defaults to 1,000 buckets per connection) haven't been tested at scale.
