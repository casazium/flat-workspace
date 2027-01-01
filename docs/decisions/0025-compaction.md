# 0025: Nightly defragmentation and compaction of PowerSync's storage

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/server/src/compaction.ts` and `compaction.test.ts`, `deploy/staging/powersync.sh`, both deployments' `powersync-compact` service (M2 PR 9c)

## Context

PowerSync keeps every operation on a bucket until it is compacted, and a fresh device downloads all of them. Spike B measured first sync slowing from 145 ms to 2–5 s after churn, and seconds in browsers. So [decision 0006](0006-row-sync-powersync.md) made scheduled compaction, with a metric of operations per live row, its first condition. M2 PR 2 then found that compaction leaves churn behind a row that never changes. The plan ([m2-sync.md](../design/m2-sync.md), "Operations") added defragmentation.

Two constraints shape how:
- **PowerSync's compactor isn't ours to import.** The service's code is under a license our policy denies. Compaction must be its own `compact` command, run in its image.
- **The image's command compacts named buckets only by their full storage name** (`6#member_workspaces|0["w_1"]`). Given a name without the `6#` prefix, it reports success and changes nothing.

Building it turned up how much defragmentation matters. Compaction folds a bucket's history into one CLEAR only up to its oldest live row. Every workspace's bucket starts with the workspace's own row, which rarely changes. So the operations from ordinary editing are never folded by compaction alone. In the test, 1,200 edits to one page left 1,203 operations after compaction (the old PUTs became MOVEs, in place). The spike's compaction reached one operation per row only because its reseeding had rewritten every row.

## Decision

- **apps/server measures the storage,** read from PowerSync's tables (`powersync.sync_rules`, `powersync.bucket_data`) at `POWERSYNC_STORAGE_URL`. For each bucket it counts:
  - its operations;
  - its live rows (rows whose latest operation is a PUT);
  - its **stuck** operations: those after its oldest live row, which compaction can't fold.

  It measures at start and daily at 04:00 UTC, after compaction. The totals are logged and served at a new `GET /api/health`. The endpoint gives totals only, never a bucket's name, which would name a workspace or a person. It also answers 503 when the database doesn't.
- **apps/server defragments daily at 02:30 UTC.**
  - A bucket is fragmented when its stuck operations exceed both 1,000 and its live rows.
  - For up to 50 such buckets, most stuck first, each in its own transaction, it rewrites the bucket's live rows by setting a column to itself. The column is one no trigger watches (`title` for pages, `role` for members, and so on). PowerSync replicates each rewrite as a fresh PUT at the bucket's end.
  - An advisory lock keeps two servers from doing this at once.
  - A table the streams sync but defragmentation doesn't know is logged and skipped. A test checks the table list against `powersync/sync-config.yaml`.
- **PowerSync compacts nightly at 03:00 UTC.** A `powersync-compact` service runs the PowerSync image with `nightly-compact`, a loop in `deploy/staging/powersync.sh`. The same script runs the service by default, and `compact` runs one compaction now. Compaction runs safely beside the live service.
- **The 1,000-operation threshold** keeps rewrites rare. A rewrite makes every device holding the bucket download its rows again. Until a bucket crosses the threshold, a fresh device downloads up to about 1,000 extra operations, which are MOVEs without row data.

## Consequences

- First sync returns to one operation per live row each night. The churn test checks this end to end against the real service with a fresh device. It counts the operations actually sent on the sync stream, before and after, not the checkpoint's `count`. The running service caches that count, so a compaction run in another process leaves it stale. Clients don't depend on it, because compaction doesn't change checksums.
- Devices holding a defragmented bucket re-download its rows that night. With the threshold, that happens to busy buckets only, about once a night at most.
- The server reads PowerSync's storage tables as PowerSync lays them out (1.29.1 at first; 1.32.4 lays them out the same, [0200](0200-powersync-1-32-4.md)). The image is pinned by digest, and an upgrade must rerun `compaction.test.ts`.
- The schedule is by clock (02:30, 03:00, 04:00 UTC). If a deployment changes `COMPACT_HOUR_UTC`, it must move the server's times too; they are constants in `compaction.ts` today.
- `GET /api/health` is public and shows storage totals. On staging that's acceptable. Before production, decide whether to put it behind the proxy's allowlist.
- 13 mutations of the module were each caught by its tests.
- Amended by [decision 0047](0047-database-storage-and-writes.md) (M3 PR 2): after more than 1,000 writes to databases, the server defragments five minutes later and asks for a compaction through a file shared with `powersync-compact`, which compacts within a minute, besides the nightly run.
