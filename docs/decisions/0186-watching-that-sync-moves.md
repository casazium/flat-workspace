# 0186: The server watches that row sync moves, not only that PowerSync runs

- Status: accepted
- Date: 2026-12-29
- Follows: [0024](0024-powersync-deployed.md) (PowerSync in the deployments), [0025](0025-compaction.md) (reading its storage) and [0139](0139-email-limit.md) (telling the operator)
- Evidence: `apps/server/src/sync-watch.ts` and its test; `apps/server/src/powersync-sync-watch.test.ts`, with PowerSync itself; `packages/db/src/sync-alert.test.ts`

## Context

Changes to the page list, databases, comments and notifications reach devices through PowerSync. Everything that watched it asked its liveness probe, which says that its process runs. An [open report](https://github.com/powersync-ja/powersync-service/issues/1003) of 28 December 2026 describes replication stopping without an error, ten times in a month, with the probe green each time, until someone restarted it. It is one report with no known cause, but it is of the storage we use (Postgres), on versions either side of ours (1.28.1 and 1.31.1; we run 1.29.1).

People would keep working on old rows, their own changes saved and nobody seeing them, and nothing would say so.

## Decision

1. **Every minute the server writes a marker to the write-ahead log, and looks whether PowerSync's checkpoint has passed the last one.** The marker is the message PowerSync writes for itself to keep moving on a quiet database (`pg_logical_emit_message(false, 'powersync', 'ping')`). It changes no row and reaches no device. Passing it took PowerSync at most 0.12 seconds when measured.
2. **The checkpoint read is the one devices are given,** from PowerSync's storage, so what is measured is what people get. If it can't be read, that counts as not moving.
3. **Sync has stalled when a marker waits and the checkpoint hasn't moved at all for five minutes.** Behind but moving, as after a large import, isn't a stall. A checkpoint that stands still passes no marker, even one beyond the log's end, as after a restore. After it is killed, PowerSync waits about a minute for its old lock, so a restart isn't one either.
4. **A first copy has an hour,** since no checkpoint moves until it is done. A copy that PowerSync has given up and marked `ERRORED` isn't a first one: devices are still given it, and it stands still, so it has five minutes like any other.
5. **While the whole database is down, no time counts.** That is another fault, which `/api/health` reports, and PowerSync waits two minutes after it before trying again. A storage that alone can't be read does count.
6. **`GET /api/health/sync` answers an uptime service:** 200, or 503 when sync has stalled or when nothing watches it. `/api/health` doesn't change with it: the deployment's own check asks that one, and a stopped sync mustn't take the API down too.
7. **The operator is emailed** at `MAIL_ALERT_EMAIL` when sync stalls, a day later if it lasts, and once it has moved for ten minutes. After that, another stop is told no sooner than six hours later: two servers that disagree, one of them unable to read the storage, would otherwise email in turns and use up the email that sign-in codes need. What was told is kept in `meta.mail_alert` (migration 0058), so a restart or a second server doesn't repeat it, and a server that starts during a stall it finds there goes on saying `stalled`.
8. **Nothing is restarted automatically.** The cause isn't known, and the server has no right to restart its neighbours. PowerSync goes on from where it stopped when restarted by hand.

## Alternatives

- **Comparing PowerSync's position with the log's end.** The log's end is nearly always a little ahead, more so on a quiet database, so it raises false alarms or needs a margin that hides real ones.
- **Changing a synced row each minute.** It would reach every device that syncs it, and pile up history that compaction must fold.
- **PowerSync's own metric** (`powersync_replication_lag_seconds`). Needs a metrics endpoint opened and something to read it, and a stopped replicator reports on itself.
- **Watching the replication slot.** It says what PowerSync has acknowledged, not what devices are given, and a pending copy has a slot of its own.

## Consequences

- A stall is told of five to six minutes after it starts. What a person sees in between is old rows, as before.
- The watch knows PowerSync's storage table and its marker as 1.29.1 has them, as [0025](0025-compaction.md) does; 1.32.4 has them the same ([0200](0200-powersync-1-32-4.md)). The tests run against the pinned image, so an update that changes either fails them.
- A second stall within six hours of the first one's end is only answered and logged, not emailed at once.
- Where nobody is emailed, or before the email has gone, a restarted server counts its five minutes, or a first copy's hour, from the start again.
- Queries that hang are given up after 15 seconds, with their connections, and stopping the server waits at most two seconds for a look.
- If the whole server is down, it can't watch or email. The uptime service is there for that, and the operator has to set it up.
- A device that can't reach PowerSync while others can isn't noticed: this watches replication, not each connection.
