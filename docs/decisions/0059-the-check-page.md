# 0059: The import check page: its own build at /check/, a policy that blocks every request, and its own service worker

- Status: accepted
- Date: 2026-12-10
- Evidence: `apps/web/check/` (entry, Vite config, browser tests), `apps/web/src/check/` (page, helpers, policy) and their tests; `apps/web/src/offline/` (a second shell); `deploy/staging/Caddyfile`; `packages/import/src/check/published.ts`, `src/fidelity/scores.ts`, `src/inline-host.ts`
- Plan: [the import check](../design/import-check.md), PR 3 of 3, sections 5 to 7

## Context

The plan asks for a public page where a team drops its export and sees a report, with three promises: nothing leaves the browser, no workspace code is loaded, and the page works offline once loaded. A route inside the workspace app keeps none of them well. The app's bundle holds the workspace code, its policy allows connections to our origin, and the importer's worker script is fetched only when a check starts. So the check's first request would come after the drop.

## Decision

- **Its own build.** The page is a second Vite build (`apps/web/check/vite.config.ts`), served at `/check/` (`/check` redirects there). It loads the importer's browser entry and the page, nothing of the app: no PowerSync, no sockets, no `/api`. `pnpm build` builds it into `dist/check` after the app, so the staging image ships both.
- **A policy that blocks every request** (`apps/web/src/check/csp.ts`), sent by Caddy for `/check/*` and as a `<meta>` in the built page:
  - `connect-src 'none'` blocks fetch, XHR, WebSocket and beacons, from the page and from the importer's worker, whose own response carries the same policy;
  - scripts, styles and workers come from our origin only, with no inline script;
  - `form-action`, `base-uri` and `object-src` are `'none'`, and so is `frame-ancestors` (header only, since a `<meta>` can't set it).
  
  Vite's module-preload polyfill is turned off, because it uses `fetch()`. A test keeps the Caddyfile's policies equal to the code's.
- **Its own service worker**, `/check/sw.js` with the scope `/check/`, built by the same precache plugin as the app's. It precaches the page, its script and the importer's worker, so a check works offline once the page has loaded. It is the one script allowed to connect, to our origin only, to fetch those files. It runs none of the check. Its caches have their own prefix, `fw-check-`, so neither worker deletes the other's when it activates.
- **Our published scores** come from the fidelity suite. `pnpm --filter @workspace/import fidelity --write-baseline` writes `src/check/published.ts` with the baseline, and the fidelity test fails if the file is stale. A team's own scores and ours are both computed per format by file extension (`scoresByFormat`), so they're measured the same way.
- **Contact link:** a `mailto:` with the subject filled in. The address is the build argument `CONTACT_EMAIL` (`VITE_CONTACT_EMAIL` to Vite). Without one, the page shows no link.
- **Downloads** are made in the page as object URLs: the full report, and one without names, which says to download the full report to get them (`toMarkdown`'s new `namesHint`).
- **Dropping:** a dropped folder is walked through its entries. Plain files are taken straight from the drop, as from a picker, so a browser that can't read a file's entry still works.
- **Tests:**
  - The browser tests (`pnpm --filter @workspace/web e2e:check`, in Chromium and WebKit, on every CI run) fail on any request between the drop and the report except the importer's worker script from our origin, and on any policy violation in that time, which is how a blocked attempt shows.
  - They also check that fetch, XHR and WebSocket are blocked, that the report can be saved, that a check can be cancelled, and that a crash can be recovered. In Chromium they check the page working offline.
  - With `CHECK_URL` set, they run against a deployed site.
  - Component tests use `@workspace/import/testing/host`, which parses in the calling thread, because a DOM test environment can't start Node's workers.

## Found on the way

Caddy applies a `header` block that deletes a header (`-Server`) only as the response is written, after the routes' own headers. So the site-wide policy had been replacing the stricter one on `/s/` read-only links, on staging too. `-Server` now has a line of its own, and a test fails if the site-wide block deletes anything again.

## Consequences

- The app's service worker doesn't list the check page's files, and the check page's worker doesn't list the app's.
- The page is staging's first public page that takes real data, and it is safe there only because nothing is sent. Any change to the page's policy or its worker needs the browser tests to pass, and should be checked against staging with `CHECK_URL`.
- Firefox isn't in the page's browser tests. The parity test covers the importer in Firefox; the page itself uses nothing Firefox lacks.
