# Backups

How the database and the attachments are backed up, and what to do when the operator is emailed (M7 PR 5; [decision 0093](../docs/decisions/0093-backups.md)). Restoring is in [restore.md](restore.md).

## What's backed up

Everything goes to one S3-compatible bucket, encrypted with `BACKUP_PASSPHRASE`. The bucket has versioning on and S3 Object Lock in governance mode for 35 days.

| What | How | When | Kept | In the bucket |
| --- | --- | --- | --- | --- |
| The database, to any moment | pgBackRest, in the `postgres` container | write-ahead log within 5 minutes; full weekly, differential daily at `BACKUP_HOUR_UTC` (1) | 14 days | `pgbackrest/` |
| The database, as a dump | `pg_dump` and the roles, through restic, in the `backups` container | daily at `BACKUP_HOUR_UTC` + 1 | 35 days | `dumps/` |
| Attachments | restic, in the `backups` container | every 15 minutes (`BACKUP_FILES_EVERY_MIN`) | 35 days | `files/` |
| A check of the attachments' backup | `restic check --read-data-subset=5%` | weekly, after the dump | | |

restic keeps a cache of each repository's index and trees on the `restic_cache` volume ([decision 0115](../docs/decisions/0115-restic-cache-volume.md)), so a new container doesn't download them from the bucket again. Removing the volume is safe: the next run downloads them once.

What isn't backed up:
- PowerSync's storage, which fills again from the database.
- Uploads in flight (`tmp/`) and imports' uploads (`imports/`).
- Workspace exports waiting to be downloaded (`exports/`), which are deleted within a day.
- Replication slots.

## Setting it up

1. **Make the bucket.** With the provider (Backblaze B2 recommended, question 10), make a private bucket with **versioning** and **Object Lock** on, in governance mode, for 35 days. Make two keys:
   - **the server's**, for this bucket only: list, read, write and delete files;
   - **the operator's**, kept off the server, which can bypass governance mode.

   On B2, turn Object Lock on when making the bucket, then set the default and make the keys with the `b2` tool (`brew install b2-tools`, then `b2 account authorize` with the master key). B2's web console sets the default in **compliance** mode, which nobody can bypass, and the tool gives each key exactly these capabilities:

   ```bash
   b2 bucket update --default-retention-mode governance --default-retention-period "35 days" <bucket>
   b2 key create --bucket <bucket> <bucket>-server listBuckets,readBuckets,listFiles,readFiles,writeFiles,deleteFiles,readBucketRetentions,readFileRetentions,readBucketEncryption
   b2 key create --bucket <bucket> <bucket>-operator listBuckets,readBuckets,listFiles,readFiles,writeFiles,deleteFiles,readBucketRetentions,readFileRetentions,readBucketEncryption,writeFileRetentions,bypassGovernance
   ```

   Each `key create` prints the key's id and the key itself, once. Put them straight into a file rather than on screen, and never into a chat or a ticket. Set the bucket's lifecycle to keep only the last version (see "Object Lock and expiry" below).
2. **Make the passphrase** with `openssl rand -hex 32`. Keep a copy away from the server, such as in the operator's password manager. Without it, no backup can be read.
3. **Check the bucket** before turning backups on, with [bucket-check.sh](backup/bucket-check.sh) and a settings file kept outside the repo (its header lists the settings): it checks the lock's mode and days, backs up to the bucket and restores from it, and checks that the server's key can't remove a locked file and the operator's can. It writes a few small locked test files and a stanza named `check-` and the time.
4. **Set, for both the `postgres` and `backups` services** (in Coolify, the resource's environment; on plain Compose, `.env`):

   ```text
   BACKUP_REPO=s3
   BACKUP_PASSPHRASE=<the passphrase>
   BACKUP_S3_ENDPOINT=<host, e.g. s3.us-west-004.backblazeb2.com>
   BACKUP_S3_BUCKET=<bucket>
   BACKUP_S3_REGION=<region, e.g. us-west-004>
   BACKUP_S3_KEY_ID=<the server's key id>
   BACKUP_S3_SECRET=<the server's key>
   ```

   Optional: `BACKUP_HOUR_UTC` (1), when the daily backup starts; `BACKUP_STANZA` (`app`), the database cluster's name in the bucket.

   For the server, set `BACKUP_ALERT_EMAIL` to the operator's address. Its emails go through the sign-in mail's Postmark server.
5. **Redeploy.** Postgres restarts with archiving on. Within a few minutes, its schedule makes the stanza and takes the first full backup, and the `backups` service takes the first attachments snapshot.
6. **Check:**
   - `node apps/server/src/admin/bin.ts backups` in the `server` container lists `pgbackrest_full` and `files` as succeeded. The dump, pruning and the weekly check first run at `BACKUP_HOUR_UTC` + 1; until a day has passed since the first backup, they aren't counted as missed.
   - In the `postgres` container, `gosu postgres pg-backups.sh info` lists the full backup and a WAL range.

## When the operator is emailed

The server looks every 15 minutes. It emails when a problem starts, again each day while it lasts, and once when everything has been well for an hour, so a problem that comes and goes is told once a day, not each time it returns. `admin backups` shows the same at any time: each kind's last success and failure, then what would be emailed.

- **"Archiving is failing"**: Postgres can't push its write-ahead log to the bucket.
  - The `postgres` container's log shows pgBackRest's error.
  - Usual causes: the bucket or the key changed, the provider is down, or the passphrase changed. Never change the passphrase: a repository can't be re-encrypted.
  - Postgres keeps the log until archiving works, so the disk fills: fix it within hours.
- **"The write-ahead log is … over …"** usually follows a failing archive. If it keeps growing and the disk is nearly full, free space on the VM. When it is kept for PowerSync, it stops growing at about `SYNC_LOG_LIMIT_GB` ([production.md](production.md), "When sync has stopped"); a failing archive has no such limit. Don't delete files in `pg_wal`: that breaks the database.
- **"No successful run of …"**: that kind of backup hasn't succeeded in 26 hours (8 days for the weekly check), or since backups began. Pruning is watched too: it's what makes deleted data leave the backups. The email quotes the last failure's output. To run it again by hand:
  - in the `postgres` container: `gosu postgres pg-backups.sh full` (or `diff`);
  - in the `backups` container: `files-backups.sh files`, `dump`, `prune` or `check`.
- **"Archiving is off"**: `BACKUP_REPO` isn't set on the `postgres` service, or `BACKUP_MODE` is `restore-only`.
- **"The write-ahead log's size can't be read"**: the server's database role can't run `pg_ls_waldir()`. `db-setup` grants it to the role the server connects as on every start ([decision 0109](../docs/decisions/0109-a-runtime-role-for-the-services.md)), so check that `db-setup` finished, or whether something was changed by hand.

## Good to know

- **A new database cluster needs a new `BACKUP_STANZA`.** pgBackRest ties a stanza to one cluster. Postgres started on an empty data volume (after "Reset all data", a lost volume, or restoring the dump) can't archive into the old stanza: the `postgres` log says "set BACKUP_STANZA to a new name", the watch emails "Archiving is failing", and the write-ahead log grows until the disk fills. Set a new name (`app-2`) and redeploy. A point-in-time restore is the same cluster and keeps its stanza.
- **A failed daily job is tried again hourly,** not each minute. If the database can't be asked whether a job ran, nothing runs until it can; the watch tells of it after 26 hours.
- **Object Lock and expiry.** The tools delete what has expired. With versioning and governance mode, a delete only hides a file, and the hidden version stays until the lock ends. The bucket's lifecycle rule should delete hidden versions once their lock ends (on B2: "keep only the last version", with days to hide set to 1).
- **Deleted data** is gone from every backup within 35 days, as both delete screens say: the dumps and files are kept 35 days, the database's point-in-time backups about three weeks (14 days of fulls, plus the week each full covers), and the lock ends 35 days after a file was written.
- **Two passphrases are not supported:** one encrypts everything. Rotating it means a new bucket prefix and new backups.
- **Requests to the bucket.** Each segment of the write-ahead log costs a list request, and Postgres closes one at least every 5 minutes because PowerSync writes to the log every half minute; each attachments backup costs 6, changed or not; the daily jobs about 30. A quiet deployment makes about 900 list requests a day, rising to about 1,200 as snapshots build up, and a restore about one more per segment it replays (288 for a day of log). B2's free daily cap on these ("Class C") is 2,500. A busy deployment writes more segments: raise the cap on B2's Caps & Alerts page before it's reached, as list requests refused at the cap stop archiving and the attachments' backups until the cap resets at midnight UTC ([decision 0105](../docs/decisions/0105-archive-the-log-every-five-minutes.md)).
- **Testing changes to the scripts:** `deploy/backup/test.sh` needs Docker and Node, and runs in CI.
