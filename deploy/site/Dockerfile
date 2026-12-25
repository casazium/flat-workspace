# The public site (decision 0150), built from the repository root: Caddy with the static files, and nothing of the app.
FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
# The app that "Sign in" opens, such as https://app.decklepad.com, or "none" until there is one: no "Sign in" then.
ARG VITE_APP_URL=none
RUN pnpm --filter @workspace/web build:site

FROM caddy:2-alpine
RUN apk upgrade --no-cache
COPY deploy/site/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist-site /srv
