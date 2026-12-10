# 0006: Row sync: PowerSync

- Status: accepted
- Date: 2026-11-22
- Evidence: [docs/spikes/spike-b-row-sync.md](../spikes/spike-b-row-sync.md), `spikes/row-sync`

## Context

Database rows, the page tree, permissions and comments sync through a relational sync engine (the proposal's architecture). The MVP needs permission-scoped sync, instant local queries over 10,000 rows (filter and sort under 200 ms), and offline edits that queue and merge.

## Options

| Option | License | Offline writes | Permission scoping | Result |
| --- | --- | --- | --- | --- |
| PowerSync 1.29 (self-hosted, Postgres storage) | Apache-2.0 since 1.28 | Yes; queued, survive restarts | Sync Streams with a membership subquery | Passes all seven scenarios |
| Zero 1.12 | Apache-2.0 | No: writes rejected after about a minute offline | Named queries resolved through our API | Fails the offline requirement; not benchmarked |

## Decision

**PowerSync, self-hosted, with Postgres bucket storage** (no MongoDB). Clients authenticate with short-lived JWTs (60 minutes or less) from our backend. Writes go through our own write endpoint, which checks membership per operation and applies batches in one transaction.

Measured on 10,000 rows (Node client, quiet machine): initial sync 145 ms, filter and sort 6 ms, server edits arrive in about 71 ms, revocation clears 10,000 rows in about 102 ms.

## Conditions this decision comes with

1. **Scheduled compaction** of bucket storage, with monitoring of operations per live row. Without it, initial sync slowed from 145 ms to 2–5 s after heavy churn.
2. **Server-side write authorization** on every operation. Sync Streams only scope reads.
3. **Conflict policy:** last writer wins per field, for the MVP. Revisit for fields where that loses work, such as long text.
4. **Revocation caveat in the security docs:** removal waits for a client's pending uploads to drain, and data on a device that never reconnects can't be recalled.
5. **Unique local database names** per account and device context.
6. **Browser measurement in M2** with `@powersync/web`, including a throttled phone-class CPU, before relying on these Node numbers for the 200 ms target on phones.

## Revisit if

- PowerSync's license changes again; the license audit would catch it.
- Browser measurements in M2 miss the 200 ms target on phone-class CPUs.
- We drop offline row edits from the MVP, which would reopen Zero.

## Amendment (2026-11-23): formula writes

Last-writer-wins per field does not apply to `FormulaDefinition`. A formula write carries a base revision and is checked per operation, as specified in [formula-write-contract.md](../design/formula-write-contract.md), which is still to be approved before this is built in M2. See [0009](0009-formula-identity.md).

## Amendment (2026-12-06): browser measurement

Condition 6 is met. `@powersync/web` 2.7.1 was measured in Chromium and WebKit on 10,000 rows, including Chromium at 4× CPU throttle with SQLite on the throttled page ([spike log, section 7](../spikes/spike-b-row-sync.md)). The filter and sort view takes 8–15 ms warm unthrottled and 44 ms in the throttled worst case, well inside 200 ms, so the decision stands. First sync takes 186–517 ms, and 1.3 s in the worst case, but only on compacted storage; uncompacted, it took seconds, which makes condition 1 a requirement for first-sync time too. The web client's dependencies and the content security policy it needs are [decision 0017](0017-powersync-web-client.md).

## Amendment (2026-12-06): defragmentation and stream limits

M2's PR 2 ([spike log, section 8](../spikes/spike-b-row-sync.md)) adds to condition 1. Compaction folds a bucket's history only from its start, so churn behind a row that never changes survives it: 800,000 operations stayed until the unchanged rows were rewritten. Production schedules **defragmentation** (rewriting the rows of buckets whose operations far outnumber their rows) as well as compaction. The same spike found that a user over PowerSync's 1,000 parameter-query results receives nothing at all. M2's streams therefore cost one result per workspace, and memberships are capped below the limit ([m2-sync.md](../design/m2-sync.md)). The decision stands.

## Amendment (2026-12-10): the app at 10,000 pages

M2's PR 14d measured the app itself on the real stack ([spike log, section 9](../spikes/spike-b-row-sync.md)): a new member's device lists 10,000 pages within 0.8–1.5 s, reopens them in 0.25–0.7 s, and a rename shows in 0.23–0.49 s. The decision stands. Two conditions are added. First, every stream query filters on the table's own columns, never through a join, since a join costs a parameter result per joined row ([decision 0044](0044-share-workspace.md)). Second, the device's queries must be able to use the local indexes on PowerSync's JSON views: a recursive step must name the workspace and start from the rows found so far, and `scale.test.ts` checks the plans.
