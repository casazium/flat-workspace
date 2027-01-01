# Production

The copy of the app real teams work in ([decision 0137](../docs/decisions/0137-production-and-releases.md); the plan is [production-and-site.md](../docs/design/production-and-site.md)). It is the stack in [deploy/coolify](coolify/README.md), on a server of its own. This page has what differs from staging, how to release, and what to do when a release is bad.

`app.example.com` stands for production's address.

## Set it up

1. **A server of its own,** added to Coolify. At least 2 vCPU and 6 GB of memory; 8 GB is safer, since Coolify builds the images on it. That is good for about 190 people with the app open at the same moment, and a bigger one alone isn't expected to raise it ([decision 0206](../docs/decisions/0206-what-one-server-holds.md)).
2. **DNS:** point `app.example.com` at it. On Cloudflare, **DNS only**.
3. **The branch:** make `production` from the commit of `main` that staging runs, and protect it as `main` is ([decision 0106](../docs/decisions/0106-branch-protection-and-ci-on-every-pr.md)): pull requests only, the same required checks, no force-push, no deletion, admins included. Leave "require branches to be up to date" off, as on `main`, or every release shows as behind. Add a ruleset for `production` that allows only **merge commits**.
4. **The resource:** make it as [coolify/README.md](coolify/README.md) says, with two differences: the branch is `production`, and **automatic deployment is off**.
5. **Settings:** the next section. Then deploy, and go through "Check it" in the Coolify guide.
6. **Backups:** set them up ([backup.md](backup.md)), and wait for the first full one.
7. **Restore it once** from that backup, by [restore.md](restore.md), before anyone is invited.
8. **A monitor** outside the server: the last section.

## Settings

**Copy no secret from staging.** Coolify makes the `SERVICE_PASSWORD_*` ones for each resource. The rest are made again:

| Setting | In production |
| --- | --- |
| `PUBLIC_URL` | `https://app.example.com`. It must be right from the first deploy: links in emails, sign-in and installed apps all belong to it |
| `ENVIRONMENT_NOTICE` | Empty |
| `REMOVED_FILES` | Empty, which is on: files no page has shown for 30 days, nor page history shows, are deleted, and those of deleted pages after 7 ([decision 0151](../docs/decisions/0151-removed-files.md)). `off` while a restore is checked ([restore.md](restore.md)) |
| `NEW_WORKSPACES` | `off` until anyone may make a workspace. It is `on` when empty |
| `POSTMARK_SERVER_TOKEN`, `MAIL_FROM`, `POSTMARK_NOTIFICATION_STREAM` | A Postmark server of its own, with the 7-day retention add-on ([sign-in.md](sign-in.md)). Approval covers the whole Postmark account, so it isn't asked for twice |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | A client of its own, published, with production's callback address |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_TOKEN_KEY` | An app and a key of its own, or empty until wanted |
| `AI_ANTHROPIC_KEY`, `AI_KEY_KEY` | Both new. Set `AI_MONTHLY_BUDGET` too: when it is empty there is no limit for the server as a whole |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Empty while the beta has no fees: billing is then off |
| `BACKUP_REPO`, `BACKUP_PASSPHRASE`, `BACKUP_S3_*` | **A bucket, keys and passphrase of its own.** With staging's, the two would write into each other's backups. Run `bucket-check.sh` on it first ([backup.md](backup.md)) |
| `BACKUP_ALERT_EMAIL` | Set it: when it is empty, nobody is told that backups fail |
| `MAIL_LIMIT`, `MAIL_LIMIT_RESETS_ON`, `MAIL_HOLD_NOTIFICATIONS`, `MAIL_ALERT_EMAIL` | Production's share of what the email provider allows, and the address you sign in with ([sign-in.md](sign-in.md#email-limits-and-refused-codes)) |
| `SYNC_LOG_LIMIT_GB` | Empty, which is 16, on a disk of 40 GB or more with room to spare. Otherwise see [When sync has stopped](#when-sync-has-stopped). If Coolify doesn't list it, add it by hand |
| `SECURITY_CONTACT`, `CONTACT_EMAIL` | The addresses people should write to |

Keep `AI_KEY_KEY`, `SLACK_TOKEN_KEY` and `BACKUP_PASSPHRASE` in a password manager. Without them, the keys, tokens and backups they lock can't be read again.

## Release

Staging deploys `main` at every merge. Production changes only when you release:

1. **Choose a commit of `main`** that staging has run for at least a day. An urgent fix needn't wait out the day, but goes through `main`, CI and staging like any other.
2. **Look at what it brings.** An added migration (`A`) means the release can't simply be undone (below). A change in `deploy/` may bring a setting to fill in first:

   ```bash
   git fetch origin && git diff --name-status origin/production <commit> -- packages/db/migrations packages/editor deploy
   ```

3. **Open a pull request into `production`** from a branch at that commit. CI runs the checks it runs on any pull request into `main`:

   ```bash
   git push origin <commit>:refs/heads/release-2027-01-15
   ```

   ```bash
   gh pr create --base production --head release-2027-01-15 --title "Release 2027-01-15" --body "What it brings"
   ```

4. **Merge it** with a merge commit, not a squash or a rebase: Git would then not know what this release brought, and the next one could conflict with it.
5. **Check that a backup ran** in the last day (`admin backups`, in the server's container).
6. **Deploy** the resource in Coolify. People's pages stay open, and save again when the server is back.
7. **Check it:** `/api/health`, `/api/health/sync`, `/sync/health` and `/powersync/probes/liveness` answer, you can sign in, and a page you type in says **Saved**.

Coolify builds the images again for production, so their system packages can be newer than the ones staging ran.

## When a release is bad

**Fix it in `main` and release again.** That is the usual answer, by a fix or by a new commit that undoes the change. Never undo it on `production` alone: Git would then leave the change out of every later release.

What doesn't work, or costs something:
- **Deploying the release before it** works only if the bad one had no migration. Older code won't start on a database with a migration it doesn't know. Take the commit from the command below: the one listed just before the merge in `git log` is the bad release itself. Afterwards, make sure Coolify follows the branch again.

  ```bash
  git fetch origin && git rev-parse origin/production^1
  ```

- **After a release that adds to the document format,** older code can damage pages that already use the addition. Such changes take two releases: the first reads the addition, the second writes it.
- **Restoring a backup** loses everything written since. It is for lost or damaged data, not for a bad release.

## Watch it from outside

The server emails about backups and about sync that has stopped, but can't say that it is down itself. Have an uptime service ask these every few minutes and email when one doesn't answer 200:

| Address | Says that |
| --- | --- |
| `https://app.example.com/api/health` | the API is up, and its database answers |
| `https://app.example.com/sync/health` | the page service is up, and its database answers |
| `https://app.example.com/powersync/probes/liveness` | the service that syncs databases and the page list is up |
| `https://app.example.com/api/health/sync` | changes to databases and the page list really reach people |

They don't see everything: a full disk, or syncing that is behind but still moving, can answer 200. None of them needs signing in or says anything about people or their work.

## When sync has stopped

`/api/health/sync` answers 503, and the server emails `MAIL_ALERT_EMAIL` (or `BACKUP_ALERT_EMAIL`), when PowerSync hasn't moved for five minutes ([decision 0186](../docs/decisions/0186-watching-that-sync-moves.md)). People's own changes are saved, but nobody sees new ones to the page list, databases or comments. The liveness probe can stay green all the while.

1. **Look at the `powersync` service's log** in Coolify. If it says that it is making a new copy (an initial replication), let it finish. If not, **restart the service.** It goes on from where it stopped, and devices catch up by themselves. It can take a minute or two to start moving.
2. **Look again** at `/api/health/sync`: it should say `"sync":"moving"` within three minutes.
3. **If it doesn't,** read the log again, and check that the database's disk isn't full: while PowerSync stands still, Postgres keeps the write-ahead log for it, up to `SYNC_LOG_LIMIT_GB` (16).
4. **If it says `unwatched`,** the server has no `POWERSYNC_STORAGE_URL`. Both compose files set it.

**Past that limit** Postgres lets go of the log, so that a full disk doesn't stop the database for everyone ([decision 0203](../docs/decisions/0203-a-limit-on-the-log-kept-for-sync.md)). PowerSync's log then says `PSYNC_S1146` and "was invalidated". Once it runs again it makes a new copy, usually by itself, and each device downloads its data again. Nothing is lost.

- **If `PSYNC_S1146` keeps coming back,** PowerSync lost its place in the middle of a copy, and doesn't start another by itself. Raise the limit first if it is too small for a copy (below). Then run this in the `postgres` container, which lets go of the lost place only. A new copy starts within a minute:

  ```bash
  psql -U app -d app -c "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE wal_status = 'lost'"
  ```

- **Before the limit, you are emailed:** that sync stands still and, with `BACKUP_ALERT_EMAIL` set, that the log is over 8 GB (`BACKUP_WAL_ALERT_GB`).
- **Choose the limit** above that second alert and at no more than half the disk. A new copy writes about 3.4 times the database's size to the same log, so keep the limit at least five times that size: with 16 GB, up to about 3 GB of database. Under what a copy needs, PowerSync never finishes one. A copy of a database over about 2 GB can set off the 8 GB email by itself.
- **It takes a restart of Postgres** to change, as a deployment does.

A new deployment says `starting` until its first copy is done, for an hour at most, counted from the server's last start. After an email that sync moves again, another stop within six hours is only shown at `/api/health/sync`: have the uptime service ask it.
