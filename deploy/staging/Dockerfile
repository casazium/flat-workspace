# The staging images (M1 plan, step 6), built from the repository root:
#   app    - Node 24 with the workspace installed; runs apps/sync or apps/server (TypeScript runs directly)
#   proxy  - Caddy serving the built web app, with /api, /sync and /powersync proxied on the same HTTPS origin
#   powersync - PowerSync with powersync/ baked in (M2 PR 9b; no bind mounts, which Coolify may not offer); it also
#               runs the nightly compaction (M2 PR 9c)
FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY . .
RUN pnpm install --frozen-lockfile

# Only what runs: no test tools in the image (M7 PR 6; docs/security-review.md).
FROM base AS prod-deps
COPY . .
RUN pnpm install --frozen-lockfile --prod

FROM deps AS web
# The import check's "send us the report" address, built into the page (docs/design/import-check.md, decision 2).
# Empty: the page shows no contact link.
ARG VITE_CONTACT_EMAIL=""
# A line over every screen that says which copy of the app this is, such as "Staging: test data only" (decision 0137).
# Empty, as in production: no line.
ARG VITE_ENVIRONMENT_NOTICE=""
RUN pnpm --filter @workspace/web build

# The services run `node` alone: npm and corepack aren't shipped, and the system's packages are brought up to date, as
# CI's image scan expects (M7 PR 6).
FROM node:24-bookworm-slim AS app
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
COPY --from=prod-deps /app /app
ENV NODE_ENV=production
# The compaction requests volume, shared with powersync-compact, whose image runs as another user (M3 PR 2). A new
# named volume takes this directory's mode, so each side can write its own file there.
RUN mkdir -p /var/lib/compact && chmod 1777 /var/lib/compact
# Uploaded attachments (M4 PR 1; decision 0060): a new named volume takes this directory's owner, so the server can
# write there.
RUN mkdir -p /var/lib/attachments && chown node:node /var/lib/attachments && chmod 700 /var/lib/attachments
USER node
CMD ["node", "apps/server/src/bin.ts"]

# Caddy 2's newest release, rather than a minor that stops getting fixes.
FROM caddy:2-alpine AS proxy
RUN apk upgrade --no-cache
COPY deploy/staging/Caddyfile /etc/caddy/Caddyfile
COPY --from=web /app/apps/web/dist /srv

# PowerSync with powersync/ baked in. powersync.sh encodes POWERSYNC_TOKEN_SECRET as PowerSync's key, then runs the service, or
# with "nightly-compact" the nightly compaction (decisions 0024 and 0025).
FROM journeyapps/powersync-service:1.29.1@sha256:4c6c2c4312e7339206dfbc5cc385ae2a6e29e2908fa0b2a2d669f07f3c959635 AS powersync
COPY powersync /config
COPY deploy/staging/powersync.sh /usr/local/bin/powersync.sh
USER root
RUN apk upgrade --no-cache && mkdir -p /var/lib/compact && chmod 1777 /var/lib/compact
# PowerSync's sync WebSocket runs on ws 8.22, which can be made to buffer pongs until it runs out of memory
# (CVE-2026-140009, fixed in ws 8.23.0); no PowerSync release has the fix yet. Put ws 8.23.2 in its place, checked
# against the registry's checksum (decision 0102). The build fails if the image no longer has ws 8.22.0 where it was,
# so a newer PowerSync is looked at, not patched blind. Take this out once PowerSync ships ws 8.23 or later.
RUN set -eu; ws=/app/node_modules/.pnpm/ws@8.22.0/node_modules/ws; \
    test "$(node -p "require('$ws/package.json').version")" = 8.22.0; \
    wget -q -O /tmp/ws.tgz https://registry.npmjs.org/ws/-/ws-8.23.2.tgz; \
    echo "93c65cec7b2aa513876caa501ca2ebc219b10a3b508e29d068cd3ef4a4e632fc25fa42af2ca4b70d95af25870155c7356d15f4968f53d33815c2699c950f55ee  /tmp/ws.tgz" | sha512sum -c -s; \
    rm -rf "$ws"; mkdir "$ws"; tar -xzf /tmp/ws.tgz -C "$ws" --strip-components=1; rm /tmp/ws.tgz; \
    chown -R root:root "$ws"; \
    cd /app/packages/rsocket-router; \
    node -e "const ws = require('ws'); if (typeof ws.WebSocketServer !== 'function' || require('ws/package.json').version !== '8.23.2') process.exit(1)"
USER web
ENV POWERSYNC_CONFIG_PATH=/config/service.yaml
ENTRYPOINT ["/usr/local/bin/powersync.sh"]
