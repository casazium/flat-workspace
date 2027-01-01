# Staging

M1's staging copy runs on one Linux host ([decision 0015](../../docs/decisions/0015-staging-host.md)). It holds:
- Postgres;
- `apps/sync` and `apps/server`, from one Node image;
- PowerSync, for row sync, with a one-shot `powersync-setup` that readies the database for it first ([decision 0024](../../docs/decisions/0024-powersync-deployed.md)), and `powersync-compact`, which compacts its storage nightly at 03:00 UTC ([decision 0025](../../docs/decisions/0025-compaction.md)). Deploy it together with the server: a change to its sync config makes every device download its rows once more ([decision 0072](../../docs/decisions/0072-favorites-and-installed-app.md));
- Caddy, which serves the web app and proxies `/api`, `/sync` and `/powersync/` on one HTTPS origin;
- ClamAV's `clamd`, which checks uploaded and imported files for malware ([decision 0097](../../docs/decisions/0097-malware-scanning.md)).

Staging data is for trying the product. It is not backed up for keeps, so don't put real data in it.

The import check at `/check/` ([decision 0059](../../docs/decisions/0059-the-check-page.md)) is the exception: it reads a team's own export in their browser and sends nothing to the host, so a real export is safe there. Caddy sends it a stricter policy than the rest of the site; `CONTACT_EMAIL` in `.env` sets its "Send us the report" address (none: no link). To check what a host sends, run the page's browser tests against it; they upload nothing:

```bash
CHECK_URL=https://staging.example.com pnpm --filter @workspace/web e2e:check
```

## Set up a host

1. Create a small Linux VM, for example 2 vCPU and 6 GB (ClamAV takes about 1 GB), with Docker Engine and the Compose plugin. Open ports 80 and 443.
2. Point a DNS name, for example `staging.example.com`, at it.
3. Clone the repository on the host, then:

```bash
cd deploy/staging
cp .env.example .env    # set SITE_ADDRESS and PUBLIC_URL to the name; fill the eight secrets with: openssl rand -hex 32
docker compose up -d --build --wait
```

Use a name of its own for `SITE_ADDRESS`, such as `staging.example.com`, rather than a bare domain: the site tells browsers that it and every name under it are HTTPS-only for a year ([decision 0111](../../docs/decisions/0111-smaller-surfaces.md)).

Caddy gets a Let's Encrypt certificate for the name on first start. `db-setup` runs the migrations, then makes the role the server and sync connect as ([decision 0109](../../docs/decisions/0109-a-runtime-role-for-the-services.md)); they start only once it has finished. `powersync-setup` runs the migrations too (the runner takes a lock, so the two don't race), then gives PowerSync's replication role its login and makes PowerSync's storage database. PowerSync starts only once that has finished. When an update changes that role's settings ([decision 0209](../../docs/decisions/0209-how-postgres-plans-syncs-queries.md)), run `docker compose restart powersync` after it: a service that hasn't changed itself keeps its old connections. To change `APP_RUNTIME_PASSWORD` or a PowerSync password, change it in `.env` and run `docker compose up -d --wait` again.

Postgres runs with logical replication on. The first update to this version restarts it.

## Check PowerSync's storage

`/api/health` answers the operator, asking from inside the deployment, with PowerSync's storage as last measured, after the night's compaction; from outside it says only whether the server and its database are up:

```bash
docker compose exec server node -e "fetch('http://127.0.0.1:4323/api/health').then((r) => r.text()).then(console.log)"
```

The figure to watch is `opsPerRow`, which should stay near 1. The server also logs each measure, and its 02:30 UTC defragmentation; `powersync-compact` logs each compaction. To compact now rather than wait for the night:

```bash
docker compose exec powersync-compact /usr/local/bin/powersync.sh compact
```

Whether changes still reach devices is another question, which `/api/health/sync` answers ([production.md](../production.md#when-sync-has-stopped)).

After bulk writes to databases (more than 1,000 rows, such as an import), the server defragments five minutes later and writes `/var/lib/compact/requested` on the `compact_requests` volume; `powersync-compact` compacts within a minute of that, besides its nightly run ([decision 0047](../../docs/decisions/0047-database-storage-and-writes.md)).

## Invite a partner and seed demo pages

```bash
docker compose exec server node apps/server/src/admin/bin.ts invite w_acme "Acme Studio" --days 30 --role owner
docker compose exec server node apps/server/src/admin/bin.ts plan w_acme team
docker compose exec sync node apps/sync/src/seed/bin.ts w_acme
docker compose exec server node apps/server/src/admin/bin.ts seed-database w_acme
```

The first command creates the workspace and prints an invite link. The second comps it as Team for 12 months, since a new workspace is on Free (3 members, no managed AI). The other two add demo pages and two demo databases ([decision 0055](../../docs/decisions/0055-staging-demo-databases.md)). Send the link privately: anyone who has it can join that workspace until it expires. Use `--role admin` or `--role member` for invites after the first owner's.

Joining signs in with a code mailed by Postmark, or with Google. Set up at least one first, as [sign-in.md](../sign-in.md) says: Postmark's `POSTMARK_SERVER_TOKEN` and `MAIL_FROM`, Google's `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, all in `.env`. With neither, nobody can sign in.

The second command fills the empty workspace with a few demo pages. It writes them straight into Postgres, after the update gate's whole-document check.

To revoke a link:

```bash
docker compose exec server node apps/server/src/admin/bin.ts revoke <invite-id>
```

## Update

```bash
git pull && docker compose up -d --build --wait
```

Updating past decision 0109 needs `APP_RUNTIME_PASSWORD` in `.env` first (`openssl rand -hex 32`): the server and sync now connect as their own role, which the setup makes, and `docker compose` refuses to start without it.

Updating past M7 PR 6f needs `POWERSYNC_TOKEN_SECRET` in `.env` first (`openssl rand -hex 32`): `docker compose` refuses to start without it. Every service restarts together, so tokens signed before the update are refused at once and the apps fetch new ones; a read-only link left open asks for one on its next reconnect ([decision 0096](../../docs/decisions/0096-token-keys-and-grant-types.md)).

Updating past M7 PR 6c adds the `clamav` service, which needs about 1 GB more memory: a 4 GB VM should grow to 6 GB first. `git pull` brings the compose file that has it, which gives the server the service's address. Files stored before the update are checked by the nightly rescan over its first nights.

## Move a host from M1's sign-in to accounts

A host first set up in M1, where partners joined by invite link without an account, moves once. A host set up since needs none of this. M1's members can't become accounts (they have no email), so partners are invited again, and mentions of them in pages keep showing a name.

1. **Before updating,** ask partners to open the app online once, so edits they made offline reach the server. Accounts have new ids, so a device's M1 copies can't send anything after the switch: the first sign-in with an account deletes them.
2. **Set up sign-in** as [sign-in.md](../sign-in.md) says, Postmark or Google or both. Without one, nobody can sign in after the update.
3. **Update** as above. `db-setup` applies the migrations before the server starts:
   - 0011 copies M1's members into `legacy_member`, which keeps their names for mentions.
   - 0012 drops M1's members, sessions and invites.

   From then on M1's invite links and sign-ins stop working.
4. **Invite each partner again** with `invite … --role`, as in [Invite a partner](#invite-a-partner-and-seed-demo-pages). The workspace keeps its pages.
5. **Once a partner has signed in, link their M1 member to their account**, so mentions of them show the name they have now:

   ```bash
   docker compose exec server node apps/server/src/admin/bin.ts legacy w_acme
   docker compose exec server node apps/server/src/admin/bin.ts link-legacy <legacy-id> <their email>
   ```

   The first lists the workspace's M1 members. The second needs an account that is, or was, in that workspace. Anyone left unlinked keeps their M1 name in mentions.

## Uploaded files

Images and files people add to pages (M4 PR 1; [decision 0060](../../docs/decisions/0060-attachments.md)) are kept on the `attachments` volume, named by their SHA-256 under a folder per workspace; Postgres records which page each belongs to. The `backups` service backs the volume up every 15 minutes, beside the database's backups ([backup.md](../backup.md)); a file no page uses is deleted by the daily sweep a week after it's first found unused, so a database restored up to a week back still finds its files. `WORKSPACE_STORAGE_GB` sets what a workspace on Free may store (2 unless set); the other plans' quotas are their own ([decision 0088](../../docs/decisions/0088-plans-and-limits.md)).

Link cards get their page's title from the server, which reads the linked page once when the card is made (M1b PR 3; [decision 0074](../../docs/decisions/0074-link-previews.md)). That is the one thing that makes the server contact other sites because a member asked. `LINK_PREVIEWS=off` turns it off; cards then show the site's name and their address. Any value but `on` or `off` (in any case) stops the server at start. The server only connects to public addresses, but it's still worth keeping the server's container off any private network it doesn't need.

Old versions of pages are kept in Postgres as long as each workspace's plan allows: 7 days on Free, 30 on Starter, a year on Team and Business. After a plan's history gets shorter, nothing older is deleted for 90 days, and owners are told 14 days before ([decision 0088](../../docs/decisions/0088-plans-and-limits.md)). `HISTORY_DAYS` is gone; it is ignored if still set.

Workspaces start on Free (3 members, no managed AI). Set a workspace's plan by hand, as a comp, with the admin command, for example `admin plan <workspace-id> team` (12 months) or `admin plan <workspace-id> team --comped-until 2028-02-03`; `admin plan <workspace-id>` shows it. The migration that added plans put every workspace already there on comped Team for 12 months.

Imports (M4 PR 2; [decision 0061](../../docs/decisions/0061-import-jobs.md)) keep their uploads on the same volume under `imports/`, counted toward the workspace's storage while the import is open, and deleted when it ends; the daily sweep deletes any left behind. They aren't backed up.

Workspace exports ([decision 0120](../../docs/decisions/0120-exporting-a-workspace.md)) are made on the same volume under `exports/` and deleted within a day. Each needs free disk of twice its size and 1 GiB more, and says so when there isn't enough. They aren't backed up. To make one on the server, as a person would get it, run this in the server's container:

```bash
node apps/server/src/admin/bin.ts export --as <account id or email> --by <your name> <workspace-id> /tmp/export.zip
```

The file holds that person's Private pages, so give it to nobody else, and delete it once they have it. Don't write it to the attachments volume, which is backed up; the command refuses to. Whom it was for and the name given with `--by` are kept in `app.export_job`.

Every uploaded and imported file is checked for malware by ClamAV's `clamd`, which runs as the `clamav` service from its own image, reached only by the server ([decision 0097](../../docs/decisions/0097-malware-scanning.md)). It needs about 1 GB of memory. On the first start it loads its signatures for a minute or a few; until it answers, uploads are refused with "files can't be checked for malware right now" and everything else works. `/api/health`, asked from inside (above), shows `malwareScanner` with the signatures' age in days; `freshclam` in the container updates them. A file found to hold malware is refused, and one found later in the nightly rescan can't be downloaded. Setting `MALWARE_SCAN=off` runs without it, knowingly: files then aren't checked, and the `clamav` service can be stopped.

## Reset all data

```bash
docker compose down -v
```

This deletes the database and the uploaded files, so every page and every invite link is gone. With backups on, set `BACKUP_STANZA` to a new name before starting again: the new database can't archive into the old one's stanza ([backup.md](../backup.md)). The bucket's backups stay until their retention ends.

## Try it on a laptop

Use `SITE_ADDRESS=localhost`, `PUBLIC_URL=https://localhost:8443`, `HTTP_PORT=8080` and `HTTPS_PORT=8443`. Caddy then issues a certificate from its own local authority, which browsers warn about. This setup was checked end to end:
- the app shell and the security headers;
- the invite sign-in with a `Secure` cookie;
- the seeded page list;
- a seeded body read over `wss://localhost:8443/sync`.

PowerSync was checked locally with the stack's own Postgres, setup and PowerSync images:
- the setup ran;
- PowerSync came up healthy;
- a token signed with `TOKEN_SECRET` opened a sync stream, and a token signed with another secret was refused. Since M7 PR 6f PowerSync's tokens are signed with `POWERSYNC_TOKEN_SECRET` instead ([decision 0096](../../docs/decisions/0096-token-keys-and-grant-types.md)).
