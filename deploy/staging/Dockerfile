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

FROM deps AS web
# The import check's "send us the report" address, built into the page (docs/design/import-check.md, decision 2).
# Empty: the page shows no contact link.
ARG VITE_CONTACT_EMAIL=""
RUN pnpm --filter @workspace/web build

FROM base AS app
COPY --from=deps /app /app
ENV NODE_ENV=production
# The compaction requests volume, shared with powersync-compact, whose image runs as another user (M3 PR 2). A new
# named volume takes this directory's mode, so each side can write its own file there.
RUN mkdir -p /var/lib/compact && chmod 1777 /var/lib/compact
# Uploaded attachments (M4 PR 1; decision 0060): a new named volume takes this directory's owner, so the server can
# write there.
RUN mkdir -p /var/lib/attachments && chown node:node /var/lib/attachments && chmod 700 /var/lib/attachments
USER node
CMD ["node", "apps/server/src/bin.ts"]

FROM caddy:2.10-alpine AS proxy
COPY deploy/staging/Caddyfile /etc/caddy/Caddyfile
COPY --from=web /app/apps/web/dist /srv

# PowerSync with powersync/ baked in. powersync.sh encodes TOKEN_SECRET as PowerSync's key, then runs the service, or
# with "nightly-compact" the nightly compaction (decisions 0024 and 0025).
FROM journeyapps/powersync-service:1.29.1@sha256:4c6c2c4312e7339206dfbc5cc385ae2a6e29e2908fa0b2a2d669f07f3c959635 AS powersync
COPY powersync /config
COPY deploy/staging/powersync.sh /usr/local/bin/powersync.sh
USER root
RUN mkdir -p /var/lib/compact && chmod 1777 /var/lib/compact
USER web
ENV POWERSYNC_CONFIG_PATH=/config/service.yaml
ENTRYPOINT ["/usr/local/bin/powersync.sh"]
