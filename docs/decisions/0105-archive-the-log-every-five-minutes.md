# 0105: The write-ahead log archived every 5 minutes, not every minute

- Status: accepted
- Date: 2026-12-19
- Evidence: `deploy/backup/postgres-entrypoint.sh` (`archive_timeout=300`); `deploy/backup/test.sh` ("archive_timeout is 5min"); [backup.md](../../deploy/backup.md), "Requests to the bucket"; [restore.md](../../deploy/restore.md), "Choose the moment".
- Amends: [decision 0093](0093-backups.md), which set `archive_timeout=60`.

## Context

- On 19 December 2026 staging's bucket reached B2's free daily cap of 2,500 list ("Class C") requests. At the cap, B2 refuses list requests until midnight UTC. pgBackRest lists before it pushes each segment, so archiving fails until then, and the log builds up on the disk.
- We counted the requests by running our images against a local S3 store behind a proxy that logged each request:
  - each segment pgBackRest pushes: 1 list (to check it isn't there already), 1 read of `archive.info`, 1 write;
  - each attachments backup with restic: 6 lists (keys, locks, index, snapshots), changed or not, plus 1 more per thousand snapshots after the first thousand;
  - the daily jobs: the database's backup and expiry 13, the dump 7, pruning 10, and the weekly check 7;
  - a restore: about 1 list per segment it replays.
- `archive_timeout` closes a segment only if something was written since the last one. PowerSync writes to the log every half minute even when nobody uses the app (seen on a local stack: a few hundred bytes every 30 s). So with `archive_timeout=60`, staging closed a segment every minute: 1,440 list requests a day, idle.
- With the attachments every 15 minutes (96 × 6) and the daily jobs, that came to about 2,050 a day, rising to about 2,330 as the attachments' snapshots build to about 3,360 over the 35 days kept (one more list a backup for each thousand past the first). That's under the cap but leaves little room: a restore that replays a day of log adds up to about 1,440, and staging was restored in place that day for the devices check ([the record](../drills/2026-12-19-devices.md)), which is the likely reason it went over.
- The restore targets are back within 2 hours and under 15 minutes of writes and files lost ([restore.md](../../deploy/restore.md); the partners' security overview).

## Decision

- **`archive_timeout` is 300 s.** A quiet deployment closes a segment every 5 minutes: 288 list requests a day in place of 1,440, and 288 reads of `archive.info` in place of 1,440 (Class B, whose free daily cap is also 2,500).
- **The attachments stay every 15 minutes.** Backing them up hourly would cut 432 a day too, but a restore goes to the newest attachments snapshot by default, so up to an hour of writes would be lost, past the 15-minute target.
- A quiet deployment now makes about 900 list requests a day, rising to about 1,200, and a restore replaying a day of log adds about 288.

## Consequences

- The newest write in the bucket is up to 5 minutes old, not 1. That's still inside the 15-minute target. On the same VM, restore.md's first step closes and sends the newest segment before Postgres stops, so a restore there loses nothing extra. On a new VM, the newest segment in the bucket can now be 5 minutes behind the newest attachments snapshot, not 1, so restoring to the snapshot's time more often stops with "recovery ended before configured recovery target was reached"; restore.md says to restore to the newest moment then, still within 15 minutes.
- A busy deployment writes a segment for each 16 MB of log as well, each with its list request. Before that nears the cap, the operator raises it on B2's Caps & Alerts page (requests past the free amount are a fraction of a cent per thousand). backup.md says so.
- Fewer forced segments also means fewer files in the bucket: each closed segment is stored whole, compressed.
