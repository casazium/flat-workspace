# Staging on Coolify

The staging stack can also run on a Coolify server ([decision 0015](../../docs/decisions/0015-staging-host.md)), using this folder's `docker-compose.yml`. It has the same images as [deploy/staging](../staging/README.md):
- Postgres;
- one Node image running `apps/sync` and `apps/server`;
- PowerSync, for row sync, after a one-shot `powersync-setup` that readies the database for it ([decision 0024](../../docs/decisions/0024-powersync-deployed.md)), and `powersync-compact`, which compacts its storage nightly at 03:00 UTC ([decision 0025](../../docs/decisions/0025-compaction.md));
- Caddy serving the web app, with `/api`, `/sync` and `/powersync/` proxied on one origin.

The difference: Coolify's proxy serves the domain over HTTPS, so Caddy listens on plain HTTP inside, and no host ports are published.

Staging data is for trying the product. Don't put real data in it.

## Create the resource

1. In Coolify, add a resource from the GitHub repository.
   - Build pack: **Docker Compose**.
   - **Base Directory:** `/`
   - **Docker Compose Location:** `/deploy/coolify/docker-compose.yml`
2. Under **Domains**, attach the domain to the **web** service with port 80, for example `https://staging.example.com:80`. The `:80` tells the proxy which container port to use; partners still open the plain https address.
3. Under **Environment Variables**, set `PUBLIC_URL` to the same https address without a port, for example `https://staging.example.com`. Coolify generates `SERVICE_PASSWORD_POSTGRES`, `SERVICE_PASSWORD_64_TOKEN`, `SERVICE_PASSWORD_64_AUTH` and PowerSync's three (`SERVICE_PASSWORD_64_POWERSYNCROLE`, `…STORAGE` and `…API`) itself; keep them. Set up sign-in too, as [sign-in.md](../sign-in.md) says: `POSTMARK_SERVER_TOKEN` and `MAIL_FROM` for codes by mail, and `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for Google. With neither, nobody can sign in.
4. Deploy.

Both services run the database migrations when they start; a lock keeps them from racing. `powersync-setup` runs them too, then readies the database for PowerSync, and exits; Coolify shows it as exited, which is expected. PowerSync starts after it.

## Check it

1. Open the domain. You should see **Sign in**, with **Continue with Google** if Google is set up.
2. Make an invite (next section) and open its link.
3. Open a page and type. The status should go to **Saved**. If it stays at "Connecting…", Coolify's proxy isn't passing the `/sync` WebSocket through: check the proxy logs in Coolify.
4. Open `/powersync/probes/liveness` on the domain. It should answer with JSON. A sign-in page instead means Caddy isn't routing `/powersync/` (check the **web** service's logs); a 502 means PowerSync isn't up (check the **powersync-setup** and **powersync** logs).
5. Open `/api/health`. It should answer `"ok": true` with a `powersync` figure; `opsPerRow` should stay near 1 from day to day. To compact now, run `/usr/local/bin/powersync.sh compact` in the **powersync-compact** container. After bulk writes to databases (more than 1,000 rows), the server asks for a compaction through a file on the `compact_requests` volume, and one follows within a minute ([decision 0047](../../docs/decisions/0047-database-storage-and-writes.md)).

## Invite a partner and seed demo pages

Run these in the containers, from Coolify's terminal for the resource if your version has one, or over SSH on the server with `docker exec` (find the container names with `docker ps`):

```bash
node apps/server/src/admin/bin.ts invite w_acme "Acme Studio" --days 30 --role owner   # in the server container
node apps/sync/src/seed/bin.ts w_acme                                     # in the sync container
```

The first command creates the workspace and prints an invite link for its first owner; send it privately. Later invites can use `--role admin` or `--role member`. The second fills the empty workspace with demo pages.

To revoke a link, run this in the server container:

```bash
node apps/server/src/admin/bin.ts revoke <invite-id>
```

## Move from M1's sign-in to accounts

A resource first deployed in M1 moves once, as [the staging README](../staging/README.md#move-a-host-from-m1s-sign-in-to-accounts) explains:
1. Ask partners to open the app online first.
2. Set up sign-in.
3. Redeploy; the server's migrations drop M1's members, sessions and invites.
4. Invite each partner again.
5. Link each partner's M1 member to their account, in the server container:

```bash
node apps/server/src/admin/bin.ts legacy w_acme
node apps/server/src/admin/bin.ts link-legacy <legacy-id> <their email>
```

## Reset all data

Delete the resource's `pgdata` volume in Coolify, then redeploy. This deletes every page and every invite.
