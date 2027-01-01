# 0093: Backups

- Status: accepted
- Date: 2026-12-17
- Evidence: `deploy/backup/` (`postgres.Dockerfile`, `files.Dockerfile`, `backup-env.sh`, `postgres-entrypoint.sh`, `pg-backups.sh`, `files-backups.sh`, `test.sh`); `deploy/staging/docker-compose.yml`, `deploy/coolify/docker-compose.yml`; `.github/workflows/ci.yml` (`backups`); `packages/db/migrations/0039_backups.sql` and `packages/db/src/backups.test.ts`; `apps/server/src/backups/` (`watch.ts`, `check-files.ts` and their tests); `apps/server/src/attachments/attachments.ts` (`fileDeletable`), `attachments/files.ts` (`has`, `list`); `apps/server/src/admin/admin.ts` (`backups`, `check-files`); `deploy/backup.md`, `deploy/restore.md`
- Plan: [M7](../design/m7-beta.md#backups-and-the-restore-drill), "Backups and the restore drill", PR 5. The bucket waits on question 10's answer (Backblaze B2 recommended).

## Context

There were no backups. The database and the attachments volume were on one VM's disk, and the READMEs said to back them up. The plan asks for: Postgres restorable to any moment in the last 14 days, a simpler nightly dump, the attachments every 15 minutes, all in an S3-compatible bucket with versioning and Object Lock, emails to the operator when anything stops, and a restore drill.

## Decision

- **New dependencies, all outside npm:**
  - [pgBackRest](https://pgbackrest.org) 2.60 (MIT), from the PostgreSQL apt repository the official Postgres image already uses.
  - [restic](https://restic.net) 0.18 (BSD-2-Clause), from Alpine 3.22's community repository.
  - tini (MIT), in both images.
  - The Postgres 17 client from Alpine (PostgreSQL License).

  All are on the allowlist. None is linked into our code; they run beside it.
- **Our Postgres image** (`deploy/backup/postgres.Dockerfile`) is `postgres:17-trixie` plus pgBackRest: it follows 17's minor releases, which are security fixes, each time it is built, but stays on Debian trixie, since a new Debian release changes glibc's collation and needs a reindex (M7 PR 6). Without `BACKUP_REPO` it's plain Postgres, so switching staging to it changes nothing until the bucket is set.
  - With `BACKUP_REPO`, the entrypoint adds `archive_mode=on`, `archive_timeout=60` (300 since [decision 0105](0105-archive-the-log-every-five-minutes.md)) and pgBackRest's `archive_command`.
  - It starts the schedule (`pg-backups.sh schedule`) as the postgres user, detached so tini (PID 1) reaps it rather than Postgres.
  - The schedule makes the stanza, takes a full backup at once if there's none, and then, daily at `BACKUP_HOUR_UTC` (1), takes a full backup if the last one is 6 days old or more, otherwise a differential. Each backup is followed by `expire`.
  - Retention is time-based, 14 days of fulls, so any moment in the last 14 days can be restored. pgBackRest leaves `pg_replslot` out by itself.
- **The backup service** (`files.Dockerfile`, Alpine with restic) mounts the attachments and reaches Postgres over the network. The mount is writable only so `restore` can put files back, as Compose can't make a service's read-only mount writable for one run. It does:
  - the attachments every `BACKUP_FILES_EVERY_MIN` (15), leaving out uploads in flight (`tmp/`);
  - at `BACKUP_HOUR_UTC` + 1, the nightly dump: `pg_dumpall --roles-only --no-role-passwords` and `pg_dump --format=custom`, as one snapshot. A dump without its roles couldn't be restored into a new cluster, as the grants name `powersync_role`;
  - after a good dump, `forget --keep-within 35d --prune --max-unused 0` on both repositories, repacking until nothing forgotten is left, so deleted data is really gone;
  - weekly, `check --read-data-subset=5%` on the files' backup.
  - **Why a second image and not pg_dump in the Postgres container:** the dump goes to the bucket through restic, which already does S3, encryption and retention. pgBackRest can't store an arbitrary file.
- **Settings:** `BACKUP_*` in both services, read by `backup-env.sh` and handed to pgBackRest and restic as their own environment variables, so no secret is written to a file.
  - `BACKUP_REPO` is `s3` or, for the tests, a folder.
  - One `BACKUP_PASSPHRASE` (20 characters or more) encrypts everything: pgBackRest's `aes-256-cbc` and restic's repository key.
  - The bucket has three prefixes: `pgbackrest/`, `dumps/` and `files/`.
  - `BACKUP_MODE=restore-only` doesn't archive or schedule anything, for a drill or a restored copy; restic reads without a lock, so even a lock file isn't written.
  - `BACKUP_STANZA` (`app`) names the database cluster in pgBackRest. A new cluster (an empty volume, the dump restored) can't archive into an older cluster's stanza: pgBackRest refuses, and the log would fill the disk. The schedule says to set a new name, and the watch emails that archiving fails.
  - The backup service turns `DATABASE_URL` into libpq's variables, so the password isn't on a command line.
- **Scheduled jobs** run once their window has passed (a day for the backups and the dump, a week for the check), and a failed one is tried again an hour later, not each minute: a forced checkpoint, a repack or 5% of the bucket read back each minute would cost. If the database can't say whether a job ran, the job waits.
- **Every run is recorded** in `meta.backup_run` (migration 0039) by the scripts themselves: kind, success, start and end, and the last lines of output when it fails. Recording never fails a backup.
- **The watch** (`apps/server/src/backups/watch.ts`) runs every 15 minutes when `BACKUP_ALERT_EMAIL` is set, and emails through the sign-in mail when:
  - archiving is off;
  - archiving is failing (`pg_stat_archiver`, the last failure newer than the last success);
  - the write-ahead log is over `BACKUP_WAL_ALERT_GB` (8), because Postgres stops when its disk fills (what it keeps for PowerSync has a limit since [decision 0203](0203-a-limit-on-the-log-kept-for-sync.md));
  - pgBackRest, the dump, the attachments or pruning haven't succeeded in 26 hours;
  - the weekly check hasn't succeeded in 8 days.

  A kind that has never succeeded is given its whole window from the first recorded run, as the nightly jobs first run up to a day after setting up.

  It emails when a problem starts, again a day later while it lasts, and once when everything has been well for an hour; a problem that returns within that hour isn't new, so archiving that fails on and off is told once a day. A failed send is tried again at the next look. Runs are kept 90 days. `admin backups` shows the same.
- **The sweep waits a week** (`fileDeletable`). The first time it finds a file no row uses, it records that moment in `app.attachment_unused`, and it deletes the file only after 7 days of that. A trigger forgets the record when a row uses the file again, so a file used and then unused again waits a full week. The table has no foreign key, because a purged workspace's files are still on disk. It decides and deletes under the per-workspace lock uploads and imports hold while they keep a file and write its row, so a file being uploaded again is never deleted between the two. The sweep's 24-hour grace for uploads in flight stays.
- **Restoring:** `pg-backups.sh restore [moment]` restores into an empty data folder, and `files-backups.sh` restores the attachments, the dump, and prints `latest-time`. `admin check-files` lists attachments whose file is missing and files nothing names. [deploy/restore.md](../../deploy/restore.md) puts them in order:
  - the database is restored to the time of the last attachments snapshot unless chosen otherwise;
  - PowerSync's storage is emptied and fills again from the restored database;
  - devices that were offline across the restore send their changes, which go through the usual checks (question 11);
  - owners are asked to check members and tokens.
- **Tested** by `deploy/backup/test.sh` in CI (the `backups` job, weekly too, rebuilding from the newest official image). It runs our image and the service with both tools writing to a folder:
  - the scheduled first full backup, a differential, archiving, the files, the dump, pruning and the check, each recorded;
  - a failed run recorded with its detail;
  - a restore to a moment between writes (200 of 300 rows), a restore to the newest moment (300 rows), the dump into an empty cluster, and the files byte for byte;
  - what's refused: a restore over a database, a moment that isn't a time, a short passphrase, `s3` without its settings.

  No S3 stand-in is added: MinIO and Garage are AGPL. The bucket itself is tested in the drill.

## Consequences

- Staging and Coolify build Postgres from our image now. Until `BACKUP_REPO` is set there, nothing is backed up and the watch is off. Both wait on the bucket (question 10).
- **PR 5 can't check pgBackRest and restic against Object Lock yet,** as the plan asked: both delete old files when they expire them. With versioning and governance mode, a delete only hides a file, so they should work, but this is checked against the bucket before the drill.
- The schedule inside the Postgres container isn't restarted if it dies; the 26-hour email says so. The image is one more to keep current; CI rebuilds it weekly, and PR 6 adds an image scan.
- Emailing owners after a restore is a step in the runbook for now; a command for it can come with the drill (PR 7).
- Losing `BACKUP_PASSPHRASE` loses every backup. The runbook says to keep it away from the server.
- The passphrase and the bucket's key are in the environment of every Postgres process, as `archive_command` needs them. The owner role is a superuser, so whoever can run SQL as it can read them (`/proc/self/environ`); since [decision 0109](0109-a-runtime-role-for-the-services.md) the server and sync connect as a role that can't. They could read the data anyway; with the key they could also delete backups, which Object Lock in governance mode prevents, as the server's key can't bypass it.
- A first full backup taken before the server has migrated `meta.backup_run` goes unrecorded, so the day's backup runs again at `BACKUP_HOUR_UTC`.
