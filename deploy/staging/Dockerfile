# The staging images (M1 plan, step 6), built from the repository root:
#   app    - Node 24 with the workspace installed; runs apps/sync or apps/server (TypeScript runs directly)
#   proxy  - Caddy serving the built web app, with /api, /sync and /powersync proxied on the same HTTPS origin
#   powersync - PowerSync with powersync/ baked in (M2 PR 9b; no bind mounts, which Coolify may not offer)
FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

FROM base AS deps
COPY . .
RUN pnpm install --frozen-lockfile

FROM deps AS web
RUN pnpm --filter @workspace/web build

FROM base AS app
COPY --from=deps /app /app
ENV NODE_ENV=production
USER node
CMD ["node", "apps/server/src/bin.ts"]

FROM caddy:2.10-alpine AS proxy
COPY deploy/staging/Caddyfile /etc/caddy/Caddyfile
COPY --from=web /app/apps/web/dist /srv

# PowerSync reads the HS256 key as base64url (powersync/service.yaml); deployments keep one TOKEN_SECRET and this
# encodes it at start, so the key can't drift from the secret apps/server signs with.
FROM journeyapps/powersync-service:1.29.1@sha256:4c6c2c4312e7339206dfbc5cc385ae2a6e29e2908fa0b2a2d669f07f3c959635 AS powersync
COPY powersync /config
ENV POWERSYNC_CONFIG_PATH=/config/service.yaml
ENTRYPOINT ["sh", "-c", "test -n \"$TOKEN_SECRET\" || { echo 'TOKEN_SECRET is required' >&2; exit 1; }; export PS_JWT_KEY=\"$(printf %s \"$TOKEN_SECRET\" | base64 | tr '+/' '-_' | tr -d '=\\n')\"; exec node service/lib/entry.js start -r unified"]
