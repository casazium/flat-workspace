# 0012: Web app stack for the public tools

- Status: accepted
- Date: 2026-11-25
- Evidence: [docs/design/partner-demo.md](../design/partner-demo.md), `apps/web`

## Context

`apps/web` starts with the flat-price calculator, the first thing a design partner sees (phase 1 of the partner-demo design). It is a static page: no server, no state beyond the page, no requests to other hosts. `CLAUDE.md` already plans `apps/web` as a React and Vite client, and Vite and happy-dom are already in the repository through the editor spike.

## Options

| Need | Option | License (checked with `npm view` and `pnpm license-audit`) | For | Against |
| --- | --- | --- | --- | --- |
| UI | **react 19.3, react-dom 19.3** | MIT | Planned in `CLAUDE.md`; the editor wrapper's ecosystem | A runtime dependency for a page this small; it will carry the product app later |
| UI | Plain DOM | Ours | No dependency | The product app needs a component model anyway; a second way to build pages |
| Build | **vite 8.3, @vitejs/plugin-react 6.3** | MIT | Already used by the editor spike; static output | |
| Component tests | **@testing-library/react 16.3, @testing-library/dom 10.4, happy-dom 21** | MIT | Tests by role and text, the way a reader finds things | |
| Browser tests | **@playwright/test 1.65** | Apache-2.0 | Already used by the spikes; Chromium, WebKit and Firefox | |
| Types | **@types/react, @types/react-dom** | MIT | | |
| Chart | A charting library | Varies | Less code | A dependency for one line chart; ours is a small SVG |

## Decision

React and Vite for `apps/web`, Testing Library with happy-dom for component tests, and Playwright for end-to-end tests. The chart is hand-written SVG. Versions are pinned exactly in `apps/web/package.json`.

The shared Vitest config now includes `.tsx` sources and tests (`include`, not `exclude`), so components are run and counted toward the coverage thresholds.

## Consequences

- The public pages ship React (about 60 KB compressed). Acceptable for a tool page; revisit if a marketing site needs to be lighter.
- The page sets a Content-Security-Policy with `connect-src 'self'`, and an end-to-end test fails on any request to another host.
- The import check's browser page (phase 2) will add a ZIP reader and a hashing library, each with its own record.
