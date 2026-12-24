# 0137: Production is a copy of its own, released by choice

- Status: accepted for the code; setting production up waits for the owner's answers in [the plan](../design/production-and-site.md)
- Date: 2026-12-24
- Follows: [0015](0015-staging-host.md) ("Production hosting is a separate decision") and [0106](0106-branch-protection-and-ci-on-every-pr.md)
- Evidence: `deploy/production.md`; `deploy/staging/Caddyfile`, `apps/web/src/install/caddy.test.ts`; `apps/web/src/EnvironmentNotice.tsx` and its test; `apps/sync/src/health.ts`, `health.test.ts`, `server.test.ts`

## Context

Staging deploys `main` at every merge, and holds test data. The first real team needs a copy that a staging mistake can't touch, at an address that never changes: installed apps, links in emails and sign-ins all belong to it.

## Decision

- **The same stack, on a server and with secrets of its own,** at an address apart from the public site's. Production starts empty; nothing is moved from staging.
- **A release is a pull request into a protected `production` branch,** deployed by hand. CI doesn't run on `main` after a merge, so a pull request is what tests the tree that will be deployed, as one into `main` is. It is merged with a merge commit, so the next release knows what this one brought.
- **A bad release is fixed forward.** The database's migrations only go up, and older code refuses a database newer than itself.
- **The app asks not to be indexed,** on both copies: Caddy sends `X-Robots-Tag: noindex` with every answer, and a read-only link keeps its stricter one. Not `robots.txt`, which would keep crawlers from reading the header. The public site will be what search engines find.
- **A copy that isn't production can say so.** `ENVIRONMENT_NOTICE` puts a line at the top of every screen of the app. It is built into the page, as `CONTACT_EMAIL` is, since the page is static files. Empty means no line, so forgetting it in production does no harm.
- **`/sync/health` says whether the page service is up and reaches its database.** `/api/health` answers for another service, so an outside monitor couldn't tell that the page service was down.
  - It asks the database, waits 3 seconds at most, and says only up or down (200 or 503).
  - It has one question open at a time. A database that hangs would otherwise be asked until the check held every connection that pages need.
  - One answer serves everyone for 5 seconds, since the address is public and asking mustn't be a way to load the database.
  - The container's own check stays as it was, a connection to the port. Postgres has a check of its own, which says so when the database is what's down.

## Consequences

- The checks don't see everything: a full disk, or syncing that has fallen behind, can still answer 200.
- Releasing takes two more steps than merging, and a second CI run.
- The import check at `/check/` isn't indexed either, until it moves to the public site.
- The import check has a page and a policy of its own, and doesn't show the notice.
