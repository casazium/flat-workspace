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
- **A new VM** needs the same deployment, with the same `BACKUP_*` settings and `BACKUP_MODE=restore-only` until the restore is checked, so nothing writes to the bucket. Make sure the old VM is stopped, or set to `restore-only` too: two servers archiving into one bucket clash. Also:
  - Its data volume starts empty, so skip step 2's first part. Build the images (`docker compose build`) and go to the restore.
  - Ubuntu's own `docker.io` package needs `docker-buildx` beside it, or the images fail to build. Docker's own packages have it.
  - The restored database keeps the old server's passwords. Give the new VM the old `POSTGRES_PASSWORD`, or set it to the new one once Postgres is open after step 2. This uses the value Compose gives the container, so it never shows in a command line (a password with `'` in it needs it doubled):

    ```bash
    docker compose exec -T postgres sh -c 'printf "ALTER ROLE app PASSWORD '\''%s'\'';\n" "$POSTGRES_PASSWORD" | psql -q -U app -d app'
    ```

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

PowerSync isn't backed up. It fills again from the restored database, and every device downloads its data again. A restore brings back no replication slots, so the first command may drop none:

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

- **What was lost:** writes after the moment chosen. That includes revocations: members removed, tokens revoked and links switched off in that window are back.
- **Put back what you know of from outside the database,** before telling anyone:
  - **accounts deleted in the window** come back, since deleting one removes it outright. The deletion emails sent in the window (Postmark's activity) name them: delete each again (`admin` has no command for it yet; it's the account's own Delete, or a support request to do it for them);
  - **sessions ended in the window** come back, `admin sign-out --all` included. Run `admin sign-out <email>` for each account you know ended one, or `admin sign-out --all` to be sure, which signs everyone out once.
- **Ask owners and admins to check who has access,** with one email each naming their workspaces (M7 PR 7; [decision 0099](../docs/decisions/0099-telling-owners-after-a-restore.md)). With `BACKUP_MODE=on` again (step 5's restore checked), first see who would be told and what it says, then send:

  ```bash
  docker compose exec server node apps/server/src/admin/bin.ts tell-owners --restored-to 2026-12-17T14:00:00Z
  docker compose exec server node apps/server/src/admin/bin.ts tell-owners --restored-to 2026-12-17T14:00:00Z --send
  ```

  It prints the newest change the database holds, and warns if that is more than an hour before the moment given, which means the moment is probably wrong. On a database with no writes in the hour before, the warning is expected. Changes after it are expected: your own checks, and devices sending what they did offline. It refuses to send while `BACKUP_MODE=restore-only`. An address Postmark refuses is skipped and named; anything else stops it, and running it again sends only to those not yet told. The email has no links and asks for nothing.

- **Devices that were offline across the restore** send what they did meanwhile once they reconnect: queued row changes and page text. These go through the same checks as any edit and are kept (question 11). So something edited after the chosen moment may reappear from a device. That's someone's work coming back, not a leak.

## The drill

Before the beta, then every three months:

1. On a new VM, of the same architecture as the server (x86-64 or ARM: the database's files don't move between them), deploy with the bucket's settings and `BACKUP_MODE=restore-only`, and **with nothing that reaches people or money:** `MAIL_TRANSPORT=off`, and `STRIPE_*`, `SLACK_*`, `AI_*` and `GOOGLE_*` unset. The copy holds real people's data, and its server runs the nightly jobs: notification email, plan and comp notices, Stripe's nightly check and final invoices. `tell-owners --send` is refused there anyway, by `restore-only`; a dry run shows what it would send. The server needs an HTTPS `PUBLIC_URL`. Without a DNS name, give it a `.localhost` one (`SITE_ADDRESS=drill.localhost`, `PUBLIC_URL=https://drill.localhost`), and check with `curl -k --resolve drill.localhost:443:127.0.0.1`. The VM's IP address won't do: Caddy finds no certificate for such connections.
2. Follow steps 2 to 5, to a moment chosen in advance, timing each.
3. By hand, with a test account: a device kept offline across the restore, with a change made meanwhile, sends it after, and a device that was online downloads everything again from PowerSync. This can't be done on the new VM: with mail off nobody can get a sign-in code there, and a device's offline work belongs to the old address. It stays open until it can be done another way ([the first drill](../docs/drills/2026-12-18.md)).
4. Write down in `docs/drills/<date>.md`, with counts and times only (the repository is public: no names, addresses, workspace ids or command output):
   - how long each step took and the whole, against the target of 2 hours;
   - the moment chosen, and how much was lost (the newest write in production against the moment), against the target of 15 minutes;
   - the counts compared;
   - anything in this runbook that was wrong. Fix it in the same pull request.

   A target missed is fixed before the beta, or after it before the next drill.
5. Add the next drill, three months on, to [the task list](../docs/tasks.md).
6. Throw the VM away.
