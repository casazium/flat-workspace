# 0203: A limit on the log Postgres keeps for sync

- Status: accepted
- Date: 2026-12-31
- Follows: [0093](0093-backups.md) (the alert at 8 GB of log), [0186](0186-watching-that-sync-moves.md) (the alert when sync stops)
- Evidence: "the limit on the log kept for sync" in `apps/server/src/config.test.ts`; the measurements below, made by hand with Postgres 17.6 and PowerSync 1.32.4

## Context

PowerSync reads changes from Postgres's write-ahead log. While it stands still, Postgres keeps every change since for it, with no limit. When the disk is full, Postgres stops, and nobody can work. Two emails warn of it, but nobody may read them in time.

Postgres can give up a reader that falls too far behind (`max_slot_wal_keep_size`). The reader then has to start again from a new copy.

## Decision

**Postgres keeps at most 16 GB of its log for PowerSync,** in both deployments. `SYNC_LOG_LIMIT_GB` changes it. That is twice the size at which the operator is emailed, so there is time to act first.

Past the limit, people lose no work. PowerSync makes a new copy, and each device downloads its data again. Where it was already making a copy, the operator has to let go of its lost place first, with one command ([production.md](../../deploy/production.md), "When sync has stopped").

## What was tried

| Case | What happened |
|---|---|
| PowerSync stopped, then the limit passed | Started again, it made a new copy by itself: 8 s for 3,000 pages. A device kept what it had meanwhile, then downloaded everything again |
| PowerSync frozen for over a minute, then the limit passed | Postgres dropped its connection after a minute, then let go of the log, which shrank at once. Once it moved again, it recovered as above |
| PowerSync frozen, and the limit passed within the minute | Postgres's checkpoint waited for it until it moved again, so the log grew past the limit. Then it recovered as above |
| PowerSync stopped in the middle of a copy, then the limit passed | Started again, it stayed stuck, by design: it doesn't repeat a copy that ran out of log. Raising the limit didn't help. With the lost slot dropped, it made a new copy by itself within about half a minute |
| The limit smaller than what a new copy writes | With a copy of a few seconds, PowerSync started again and again and never finished, writing gigabytes. A longer one should end stuck, as above |

The last two are why the limit isn't tighter. PowerSync keeps its own tables in the same Postgres, so its copy goes through the same log: 96 MB for a database of 36 MB, and 289 MB for one of 86 MB, 3.4 times its size at the most. The limit should stay at least five times the database's size.

## Alternatives considered

- **No limit, only the alerts,** as before. A weekend without reading email could stop the database.
- **A limit under the alert.** Sync would start over before anyone was told.
- **A time limit** (`idle_replication_slot_timeout`). It arrived in Postgres 18, and time doesn't say how full the disk is.
- **PowerSync's tables in a Postgres of their own.** Its copy would no longer write to this log. One more database to run and back up, for a case that hasn't come up.

## Consequences

- It isn't exact: Postgres applies it at its checkpoints, so the log can pass it for a while.
- The disk needs room for the limit, twice over to be safe. The default suits a disk of 40 GB or more.
- As the database nears 3 GB, the limit has to grow with it.
- It limits only what is kept for PowerSync. When backups can't be sent, Postgres still keeps the log without limit, and the alert says so.
