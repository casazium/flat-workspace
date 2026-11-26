# The staging images (M1 plan, step 6), built from the repository root:
#   app    - Node 24 with the workspace installed; runs apps/sync or apps/server (TypeScript runs directly)
#   proxy  - Caddy serving the built web app, with /api and /sync proxied on the same HTTPS origin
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
