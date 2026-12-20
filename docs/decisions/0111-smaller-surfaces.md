# 0111: Smaller surfaces

Status: accepted, 20 December 2026

## Context

A review of the whole code base found a handful of places that gave more than they needed to: more detail to the public, more rights to a container, or more room to someone repeating a request. None of them exposes data on its own. Each makes another mistake easier to use.

## Decision

- **Key checks are limited.** `POST /api/ai/check` and `POST /api/ai/key` ask an AI provider, or the address a workspace gave as its endpoint, for its models, from the server. Together they're limited to 20 a minute per workspace (`CHECKS_PER_MINUTE`), in memory, like the other per-minute limits (one API process serves a deployment). Past that they answer 429 with the code `rate`, before anything is asked. Someone setting up a key needs a few. The count is per workspace, so an owner of several has 20 in each, and a request refused for its input still counts.
- **`/api/health` tells the public only whether it's up.** A request carrying the client address header (`CLIENT_IP_HEADER`, `x-real-ip` by default), which the proxy sets on every request it passes, gets `ok` and `database`. A request without it came from inside the deployment, like the container's health check or an operator's `docker compose exec`, and also gets PowerSync's storage and the scanner's state. The status code still depends only on the database.
- **The backup service isn't root.** Its image runs as uid and gid 1000, the server's own user (`node` in its image), which owns the attachments. Backing up reads them as their owner, and a restore writes files the server owns. A restore now takes the snapshot's folder into the volume (`latest:/var/lib/attachments`) rather than restoring to `/`, so it never touches folders the user doesn't own. The image makes `/var/lib/attachments` with the same owner and mode as the server's, so a new volume mounted there first is right either way.
- **HSTS covers subdomains.** `includeSubDomains`, so no name under the site's can be used over plain HTTP to set a cookie the site would read. Not `preload`: a list built into browsers can't be left quickly if a name ever has to go back to HTTP.
- **The image build sees less, and git ignores every settings file.** `.dockerignore` also leaves out `.claude`, any `*.env` and `.envrc`, key files (`*.pem`, `*.key`, `*.p12`), logs, `.DS_Store`, and research scratch. The image is built with `COPY . .`, so a file left in a working copy would otherwise end up in it. `.gitignore` adds `*.env` and `.envrc`: the Coolify README has `local.env` made at the top of the repo, which `.env.*` didn't cover.
- **CI runs exact code.** Every action is pinned to a commit, with its release in a comment, and every tool image CI runs (Caddy's for checking the Caddyfile, gitleaks, osv-scanner, Trivy, ClamAV) to a digest. A tag can be moved to other code; a commit or digest can't. Dependabot opens one pull request a month that moves the actions together (`.github/dependabot.yml`); the images are moved by hand, as their versions already were. A test (`tools/advisories/src/ci-pins.test.ts`) fails on an action or image that isn't pinned. The images the deployment itself builds from (`node`, `caddy`, `alpine`) stay on their tags, so a rebuild picks up their security fixes, and the weekly scan checks them.

## Consequences

- An operator reads PowerSync's figure and the scanner's state with `docker compose exec server node -e "fetch('http://127.0.0.1:4323/api/health').then((r) => r.text()).then(console.log)"`, or from Coolify's terminal, rather than in a browser. The deployment READMEs say so.
- If the API were ever reached without the proxy, it would tell everyone what it tells the operator, as before. That includes other containers on the same Docker network. This settles decision 0025's open question about putting the figure behind the proxy.
- A workspace trying many keys or endpoints in a row waits a minute after 20.
- A site served at a bare domain rather than a name under one makes every name under it HTTPS-only for a year. The READMEs say so.
- The end-to-end backup test (`deploy/backup/test.sh`) writes attachments as the server does (owned by 1000, unreadable to others), restores them into a new volume, and checks that every restored file belongs to 1000 and that the image runs as 1000. It passed.
- Restored files belong to 1000 whatever their owner was in the snapshot. Only the server's user ever owned them.
