# Restoring

How to bring the database and the attachments back from the bucket, onto the same VM or a new one, and the drill that proves it works (M7 PR 5; [decision 0093](../docs/decisions/0093-backups.md); [backup.md](backup.md) for what's backed up). Targets: back within 2 hours, losing under 15 minutes of writes and files.

Commands are for Compose on the VM, from the folder with the deployment's compose file: `deploy/staging`, or on a Coolify server the resource's folder under `/data/coolify/applications/`, over SSH. Coolify's own terminal only reaches running containers, and a restore needs Postgres stopped. Volume names below are staging's (`flat-workspace-staging_…`); `docker volume ls` shows the deployment's. On Coolify, the reverse proxy is `web` rather than `proxy`.

## Before starting

- **Choose the moment.** The default is the time of the newest attachments snapshot, so every file the database names is there:

  ```bash
  docker compose run --rm --no-deps backups latest-time
  ```

  The newest moment of the database is up to a minute old, not 15 minutes (the log is archived each minute; on the same VM, the last minute is in the data set aside in step 2, not in the bucket). Restoring to it loses fewer writes but may miss files uploaded since the last snapshot. Those show "Image unavailable" in pages, and `admin check-files` lists them.
- **Write down** the start time, and counts to compare with afterwards:
  - with the old database still running: `admin backups`, and `SELECT count(*) FROM app.workspace / app.page / app.attachment / auth."user"`;
  - in the drill: the same counts from production.
- **A new VM** needs the same deployment, with the same `BACKUP_*` settings and `BACKUP_MODE=restore-only` until the restore is checked, so nothing writes to the bucket. Make sure the old VM is stopped, or set to `restore-only` too: two servers archiving into one bucket clash.

## 1. Stop what writes

```bash
docker compose stop proxy server sync powersync powersync-compact backups
```

People see the app as offline, and their devices keep working offline and send their changes later.

## 2. The database

1. Stop Postgres and set its data folder aside rather than deleting it:

   ```bash
   docker compose stop postgres
   ```

   Then copy its volume aside, and empty it. Docker can't rename a volume, and pgBackRest restores only into an empty folder:

   ```bash
   docker volume create flat-workspace-staging_pgdata_old
   docker run --rm -v flat-workspace-staging_pgdata:/from -v flat-workspace-staging_pgdata_old:/to alpine cp -a /from/. /to/
   docker compose rm -sf postgres && docker volume rm flat-workspace-staging_pgdata
   ```

   Compose makes the volume again, empty, at the next step. Delete the copy once the restore is checked.
2. Restore into the empty data volume, to the moment chosen, or to the newest moment without one:

   ```bash
   docker compose run --rm --no-deps --user postgres --entrypoint pg-backups.sh postgres restore 2027-01-05T10:15:00Z
   ```

3. Start Postgres. It replays the log to the moment, then opens:

   ```bash
   docker compose up -d postgres
   ```

   `docker compose logs postgres` should show `recovery stopping before commit…` and then `database system is ready to accept connections`.

**If the point-in-time backups can't be used**, the nightly dump is the way back. It's up to a day older. The dump goes into a new database cluster, which can't archive into the old cluster's stanza (its log would pile up until the disk fills), so give it a new one:

1. Empty the data volume as in step 2.1, set `BACKUP_STANZA` to a new name for the `postgres` service (`app-2`, then `app-3` the next time), and start it: `docker compose up -d postgres`.
2. Restore the dump into it:

   ```bash
   docker compose run --rm --no-deps backups restore-dump
   ```

3. The old stanza's backups stay in the bucket until their retention ends; to restore from them, set `BACKUP_STANZA` back.

## 3. The attachments

Restore into the `attachments` volume:

```bash
docker compose run --rm --no-deps backups restore
```

Files are named by their content, so a file already there has the same bytes. A snapshot other than the newest: `restore <id>`, with ids from `snapshots`.

## 4. PowerSync

PowerSync isn't backed up. It fills again from the restored database, and every device downloads its data again:

```bash
docker compose exec postgres psql -U app -d app -c "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots"
docker compose exec postgres psql -U app -d app -c "DROP DATABASE powersync_storage"
docker compose up -d powersync-setup powersync powersync-compact
```

`powersync-setup` makes the storage database again and gives the roles their logins. The dump keeps no passwords.

## 5. Check, then open

1. Start the rest: `docker compose up -d`.
2. In the `server` container:
   - `node apps/server/src/admin/bin.ts check-files` lists attachments whose file is missing and files nothing names. A few files uploaded after the chosen moment are expected among the unused; the sweep deletes them a week from now. Missing files mean the attachments' snapshot is older than the database.
   - `node apps/server/src/admin/bin.ts backups`.
   - `node apps/server/src/admin/bin.ts rescan` marks every file's malware verdict due, so the nightly rescan checks them all again: a file the restored database calls clean may have been found infected after the chosen moment ([decision 0097](../docs/decisions/0097-malware-scanning.md)).
3. Compare the counts with those written down. Sign in, open a page with history and an image, and a database with rows.
4. On a new VM, set `BACKUP_MODE=on` (or remove it) once the old VM can't write to the bucket again, and redeploy.
5. On the same VM or a new one, take a full backup at once, as the restored database is on a new timeline: `docker compose exec -u postgres postgres pg-backups.sh full`.

## 6. Tell people

- **What was lost:** writes after the moment chosen. That includes revocations: members removed, tokens revoked and links switched off in that window are back. Email every workspace's owners to check their members, guests, tokens, connected apps and links. This list is the one to send:

  ```sql
  SELECT DISTINCT u.email FROM app.workspace_member m JOIN auth."user" u ON u.id = m.user_id
   JOIN app.workspace w ON w.id = m.workspace_id
   WHERE m.role = 'owner' AND m.removed_at IS NULL AND w.deleted_at IS NULL;
  ```

- **Devices that were offline across the restore** send what they did meanwhile once they reconnect: queued row changes and page text. These go through the same checks as any edit and are kept (question 11). So something edited after the chosen moment may reappear from a device. That's someone's work coming back, not a leak.

## The drill

Before the beta, then every three months:

1. On a new VM, deploy with the bucket's settings and `BACKUP_MODE=restore-only`.
2. Follow steps 2 to 5, to a moment chosen in advance, timing each.
3. Write down in `docs/drills/<date>.md`:
   - how long each step took and the whole;
   - the moment chosen, and how much was lost (the newest write in production against the moment);
   - the counts compared;
   - anything in this runbook that was wrong. Fix it in the same pull request.
4. Throw the VM away.
