# 0024: PowerSync in the deployments, behind /powersync/

- Status: accepted
- Date: 2026-12-07
- Evidence: `deploy/staging/{Caddyfile,Dockerfile,docker-compose.yml}`, `deploy/coolify/docker-compose.yml`, `packages/db/src/powersync.ts` and its test, `apps/web/e2e/powersync.spec.ts` (M2 PR 9b)

## Context

[Decision 0023](0023-powersync-streams.md) put the product's PowerSync service in the development compose file, with a replication role made by migration 0007 without a login. Staging (on a VM, or on Coolify, [decision 0015](0015-staging-host.md)) needs the same service. That raises four questions:
- how the role gets its password;
- how the configuration reaches the container;
- how the browser reaches the service;
- what the page's content security policy must allow for PowerSync's client.

## Decision

- **A one-shot setup service readies the database:** `powersync-setup`, which runs `node packages/db/src/bin.ts powersync` in the app image. The service:
  - migrates first, so the publication lists every synced table before PowerSync's first start;
  - gives `powersync_role` its login;
  - creates or updates the storage role `powersync_storage` and creates its database.

  Every step can run again, so it runs on every start; a second run changes only the passwords. Passwords never reach the statement log (`log_statement` is off for the transaction), are at least 24 characters, and must differ. A session-level advisory lock serializes two setups, because `CREATE DATABASE` can't run in a transaction. PowerSync starts only after the setup completes (`service_completed_successfully`).
- **The configuration is baked into an image,** a `powersync` target in the staging Dockerfile built from the pinned upstream image, with `powersync/` copied in. Neither deployment bind-mounts files, which Coolify may not offer.
- **One secret signs both kinds of token.** *Changed in M7 PR 6f ([decision 0096](0096-token-keys-and-grant-types.md)): PowerSync has a secret of its own, `POWERSYNC_TOKEN_SECRET`, which its entrypoint encodes instead.* PowerSync wants its HS256 key base64url-encoded (`PS_JWT_KEY`). The image's entrypoint encodes `TOKEN_SECRET` when it starts, so the key can't drift from the secret `apps/server` signs with. A local run of the staging stack checked this with a secret holding `+`, `/`, `=`, `?` and `~`: a token apps/server's code signed was accepted, and one signed with another secret was refused.
- **The browser reaches PowerSync on the app's own origin, at `/powersync/`.** Caddy strips the prefix and passes each piece of the sync stream on as it comes (`flush_interval -1`). Vite's development and preview servers do the same, matching `^/powersync/` so `/powersyncx` stays the web app's. `connect-src 'self'` is unchanged, and the session cookie stays first-party.
- **The content security policy allows WebAssembly and still blocks eval:** `script-src 'self' 'wasm-unsafe-eval'`. Caddy sends the policy as a header, because a `<meta>` policy doesn't reach workers, and PowerSync's client runs SQLite in one. `index.html` keeps the same `<meta>` policy for the development servers.
- **Postgres runs with `wal_level=logical`** in both deployments, with 10 replication slots and WAL senders.
- **The end-to-end CI job uses the development compose file's Postgres,** not a GitHub service container, and starts PowerSync after migrating. The browser tests reach PowerSync through the preview server's proxy. The check job also parses both compose files and validates the Caddyfile.

## Consequences

- A deployment has three more secrets. On a VM they are `POWERSYNC_ROLE_PASSWORD`, `POWERSYNC_STORAGE_PASSWORD` and `POWERSYNC_API_TOKEN` in `.env`. On Coolify they are generated as `SERVICE_PASSWORD_64_POWERSYNCROLE`, `SERVICE_PASSWORD_64_POWERSYNCSTORAGE` and `SERVICE_PASSWORD_64_POWERSYNCAPI`. They go into connection addresses, so they must be URL-safe; `openssl rand -hex 32` and Coolify's generated passwords are. *Since M7 PR 6f ([decision 0096](0096-token-keys-and-grant-types.md)) there is a fourth, PowerSync's token secret: `POWERSYNC_TOKEN_SECRET` on a VM, `SERVICE_PASSWORD_64_POWERSYNCTOKEN` on Coolify.*
- Turning on logical replication restarts Postgres the first time a deployment updates to this version.
- The browser tests check the route and the policy (`apps/web/e2e/powersync.spec.ts`). Code Playwright evaluates is exempt from the page's policy, so the eval check runs strings through timers and counts the violations the page reports. Mutations of each were caught: dropping `'wasm-unsafe-eval'`, adding `'unsafe-eval'`, a prefix match instead of `^/powersync/`, and no prefix rewrite.
- The client doesn't use the route yet; PR 10a does.
