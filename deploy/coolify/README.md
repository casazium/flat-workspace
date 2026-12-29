# Staging on Coolify

The staging stack can also run on a Coolify server ([decision 0015](../../docs/decisions/0015-staging-host.md)), using this folder's `docker-compose.yml`. It has the same images as [deploy/staging](../staging/README.md):
- Postgres;
- one Node image running `apps/sync` and `apps/server`;
- PowerSync, for row sync, after a one-shot `powersync-setup` that readies the database for it ([decision 0024](../../docs/decisions/0024-powersync-deployed.md)), and `powersync-compact`, which compacts its storage nightly at 03:00 UTC ([decision 0025](../../docs/decisions/0025-compaction.md));
- Caddy serving the web app, with `/api`, `/sync` and `/powersync/` proxied on one origin;
- ClamAV's `clamd`, which checks uploaded and imported files for malware ([decision 0097](../../docs/decisions/0097-malware-scanning.md)). Give the host about 1 GB more memory for it.

The difference: Coolify's proxy serves the domain over HTTPS, so Caddy listens on plain HTTP inside, and no host ports are published.

Staging data is for trying the product. Don't put real data in it. Set `ENVIRONMENT_NOTICE` to a short line, such as `Staging: test data only`, and every screen of the app says so (it is built into the page, so it changes with the next deploy).

Production is the same stack, on a server and with secrets of its own: [production.md](../production.md).

## Create the resource

1. In Coolify, add a resource from the GitHub repository.
   - Build pack: **Docker Compose**.
   - **Base Directory:** `/`
   - **Docker Compose Location:** `/deploy/coolify/docker-compose.yml`
2. Under **Domains**, attach the domain to the **web** service with port 80. Older Coolify versions take it as one address, `https://staging.example.com:80`; newer ones have separate fields: **Protocol** `https`, **Domain** `staging.example.com` (without `https://`), **Port** `80`, and no **Path**. The port is the container's: partners still open the plain https address. Point the domain's DNS at the Coolify server, and if Cloudflare serves it, make the record **DNS only** so Coolify's proxy can get the certificate.
3. Under **Environment Variables**, set `PUBLIC_URL` to the same https address without a port, for example `https://staging.example.com`. Coolify generates `SERVICE_PASSWORD_POSTGRES`, `SERVICE_PASSWORD_64_TOKEN`, `SERVICE_PASSWORD_64_AUTH`, PowerSync's four (`SERVICE_PASSWORD_64_POWERSYNCROLE`, `…STORAGE`, `…API` and `…TOKEN`, the secret PowerSync's tokens are signed with) and `SERVICE_PASSWORD_64_APPRUNTIME`, the password of the role the server and sync connect as ([decision 0109](../../docs/decisions/0109-a-runtime-role-for-the-services.md)), itself; keep them. Set up sign-in too, as [sign-in.md](../sign-in.md) says: `POSTMARK_SERVER_TOKEN` and `MAIL_FROM` for codes by mail, `POSTMARK_NOTIFICATION_STREAM` for email about unread notifications, and `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for Google. `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_TOKEN_KEY` are for [messages in Slack](../sign-in.md#slack), and optional. `AI_ANTHROPIC_KEY`, `AI_KEY_KEY`, `AI_WORKSPACE_MONTHLY_CAP`, `AI_MONTHLY_BUDGET`, `AI_PAID_DEFAULT_CAP`, `AI_PAID_MAX_CAP`, `AI_COMP_MONTHLY_BUDGET`, `AI_PERSON_DAILY_CAP`, `AI_CHAT_ANSWER_CAP`, `AI_ENDPOINT_PORTS` and `AI_PRIVATE_ENDPOINTS` are for [AI](../sign-in.md#ai), and optional. `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `BILLING_ALERT_EMAIL` are for [payments through Stripe](../sign-in.md#stripe-payments), and optional: without them the plan screen sells nothing and plans are set with `admin plan`. With neither Postmark nor Google, nobody can sign in. Optionally, set `CONTACT_EMAIL` to the address the import check's "Send us the report" link writes to; it's built into the page, so redeploy after changing it. Without it, the page shows no contact link.
4. Deploy.

`db-setup` runs the database migrations, makes the role the server and sync connect as ([decision 0109](../../docs/decisions/0109-a-runtime-role-for-the-services.md)), and exits; the server and sync start after it. `powersync-setup` runs the migrations too (a lock keeps the two from racing), then readies the database for PowerSync, and exits; PowerSync starts after it. Coolify shows both as exited, which is expected.

## Check it

1. Open the domain. You should see **Sign in**, with **Continue with Google** if Google is set up.
2. Make an invite (next section) and open its link.
3. Open a page and type. The status should go to **Saved**. If it stays at "Connecting…", Coolify's proxy isn't passing the `/sync` WebSocket through: check the proxy logs in Coolify.
4. Open `/sync/health` on the domain. It should answer `{"ok":true,"database":"up"}`: the page service is up, and reaches its database. Then open `/powersync/probes/liveness`. It should answer with JSON, and `/api/health/sync` with `"sync":"moving"` a few minutes after the first start. A sign-in page instead means Caddy isn't routing `/powersync/` (check the **web** service's logs); a 502 means PowerSync isn't up (check the **powersync-setup** and **powersync** logs).
5. Open `/check/`. You should see **Check your export before you move**. Its security policy is stricter than the rest of the site's: to confirm what the server sends, run the page's browser tests against the domain (they upload nothing): `CHECK_URL=https://staging.example.com pnpm --filter @workspace/web e2e:check`.
6. Serve it at a name of its own, such as `staging.example.com`, not a bare domain: the site tells browsers that it and every name under it are HTTPS-only for a year ([decision 0111](../../docs/decisions/0111-smaller-surfaces.md)). Open `/api/health`. It should answer `{"ok":true,"database":"up"}`, and no more: the rest is only told to the operator. In the **server** container, `node -e "fetch('http://127.0.0.1:4323/api/health').then((r) => r.text()).then(console.log)"` adds the `powersync` figure and the scanner's state; `opsPerRow` should stay near 1 from day to day. To compact now, run `/usr/local/bin/powersync.sh compact` in the **powersync-compact** container. After bulk writes to databases (more than 1,000 rows), the server asks for a compaction through a file on the `compact_requests` volume, and one follows within a minute ([decision 0047](../../docs/decisions/0047-database-storage-and-writes.md)).

## Invite a partner and seed demo pages and databases

Run these in the containers, from Coolify's terminal for the resource if your version has one, or over SSH on the server with `docker exec` (find the container names with `docker ps`):

```bash
node apps/server/src/admin/bin.ts invite w_acme "Acme Studio" --days 30 --role owner   # in the server container
node apps/server/src/admin/bin.ts plan w_acme team                        # in the server container
node apps/sync/src/seed/bin.ts w_acme                                     # in the sync container
node apps/server/src/admin/bin.ts seed-database w_acme                    # in the server container
```

The first command creates the workspace and prints an invite link for its first owner; send it privately. Later invites can use `--role admin` or `--role member`. The second comps it as Team for 12 months, since a new workspace is on Free (3 members, no managed AI). The third fills the empty workspace with demo pages. The fourth adds two demo databases, **Projects** and **Tasks**, linked both ways, with a board, a rollup and a formula ([decision 0055](../../docs/decisions/0055-staging-demo-databases.md)); it refuses a workspace that already has them.

To revoke a link, run this in the server container:

```bash
node apps/server/src/admin/bin.ts revoke <invite-id>
```

## Move from M1's sign-in to accounts

A resource first deployed in M1 moves once, as [the staging README](../staging/README.md#move-a-host-from-m1s-sign-in-to-accounts) explains:
1. Ask partners to open the app online first.
2. Set up sign-in.
3. Redeploy; the migrations drop M1's members, sessions and invites.
4. Invite each partner again.
5. Link each partner's M1 member to their account, in the server container:

```bash
node apps/server/src/admin/bin.ts legacy w_acme
node apps/server/src/admin/bin.ts link-legacy <legacy-id> <their email>
```

## Try it on a laptop

Coolify runs the compose file from the repository's root, so do the same, publish the **web** service, and set the variables Coolify would generate. In development the server can't send mail, so the check runs the server with `NODE_ENV=development` and sends sign-in codes to a file inside its container; everything else runs as it would on the server. Put this in an override file outside the repository:

```yaml
services:
  web:
    ports: ["127.0.0.1:8480:80"]
  server:
    environment:
      NODE_ENV: development
      MAIL_TRANSPORT: file
      MAIL_FILE: /tmp/mail.log
```

```bash
docker compose -p fwstg --project-directory . --env-file local.env -f deploy/coolify/docker-compose.yml -f override.yml up -d --build --wait
```

`local.env` holds `PUBLIC_URL=http://localhost:8480` and a random value for each `SERVICE_PASSWORD_*` variable above. Read a sign-in code with `docker compose … exec server tail /tmp/mail.log`. Code requests from one address are limited to a few a minute, so space out sign-ins.

Checked this way on 2026-12-10, with M3: every service healthy, `/api/health` with its PowerSync figure, `/powersync/probes/liveness`, sign-in by code and joining by invite, a seeded page's text saved over `/sync`, a database with a row and a formula made in Chromium, stored in Postgres, and computed for a second member in WebKit, and the demo databases' table, board, relation, rollup and formula.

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

Every uploaded and imported file is checked for malware by ClamAV's `clamd`, which runs as the `clamav` service from its own image, reached only by the server ([decision 0097](../../docs/decisions/0097-malware-scanning.md)). It needs about 1 GB of memory. On the first start it loads its signatures for a minute or a few; until it answers, uploads are refused with "files can't be checked for malware right now" and everything else works. `/api/health`, asked from inside the server container (step 6 above), shows `malwareScanner` with the signatures' age in days; `freshclam` in the container updates them. A file found to hold malware is refused, and one found later in the nightly rescan can't be downloaded. Setting `MALWARE_SCAN=off` runs without it, knowingly: files then aren't checked, and the `clamav` service can be stopped. A resource deployed before M7 PR 6c gets the service on its next deploy from the repository, as the compose file names it.

## Where to report a security problem

Set `SECURITY_CONTACT` to the address people should report security problems to, such as `security@example.com`, or an https page. The server publishes it at `/.well-known/security.txt` ([RFC 9116](https://www.rfc-editor.org/rfc/rfc9116); [decision 0101](../../docs/decisions/0101-security-txt.md)), with an `Expires` half a year ahead, and `/security.txt` redirects there. Without it there is none. Anything but an address or an https URL stops the server at start.

## Reset all data

Delete the resource's `pgdata` and `attachments` volumes in Coolify, then redeploy. This deletes every page, every uploaded file and every invite.

With backups on, set `BACKUP_STANZA` to a new name before starting again: the new database can't archive into the old one's stanza ([backup.md](../backup.md)). The bucket's backups stay until their retention ends.
