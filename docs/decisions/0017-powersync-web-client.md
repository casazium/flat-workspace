# 0017: PowerSync's web client

- Status: accepted
- Date: 2026-12-06
- Evidence: [docs/spikes/spike-b-row-sync.md](../spikes/spike-b-row-sync.md), section 7; `spikes/row-sync/src/web`

## Context

Decision [0006](0006-row-sync-powersync.md) chose PowerSync for row sync on the strength of its Node client, and made browser measurement a condition (condition 6). M2's first pull request ([m2-sync.md](../design/m2-sync.md), PR 1) measures `@powersync/web` in Chromium and WebKit, so the package enters the repository now, in `spikes/row-sync` only. `apps/web` adds it in M2's client pull request (PR 10a). The plan's record for M2's other dependencies and providers (its PR 3) becomes 0018.

## Options

Licenses checked with `npm view` and each package's LICENSE file on 2026-12-06; `pnpm license-audit` passes with them installed.

| Package (version) | License | Note |
| --- | --- | --- |
| `@powersync/web` 2.7.1 | Apache-2.0 | The browser client: SQLite compiled to WebAssembly, run in a worker, synced from the PowerSync service |
| `@powersync/common` 2.5.1, `@powersync/shared-internals` 1.6.1 | Apache-2.0 | Peers of `@powersync/web`, installed at its versions. `@powersync/node` 1.3.1 keeps its own pinned 2.5.0 and 1.6.0 |
| `@journeyapps/wa-sqlite` 2.0.10 | MIT (LICENSE file) | PowerSync's fork of wa-sqlite. Its `package.json` has no `license` field, but the package ships an MIT LICENSE, which pnpm reports. It is published under the `@journeyapps` scope by PowerSync, so the proposal's warning about the unrelated `wa-sqlite` npm name doesn't apply. SQLite itself is public domain |
| `comlink` 4.4, `commander` 12.1 | Apache-2.0, MIT | Transitive |
| `vite` 8.3, `@playwright/test` 1.65 | MIT, Apache-2.0 | Development only, already used by `apps/web` and `spikes/editor-bench` |

## Decision

Use `@powersync/web` for the browser, at exact versions, on the default storage (`IDBBatchAtomicVFS`), which meets every target in both browsers. The origin-private file system (`OPFSCoopSyncVFS`) is faster, most of all in WebKit (first sync 186 against 517 ms; the view from the local copy 87 against 175 ms), and is adopted in M2's client pull request (PR 10a) only if it works in iOS Safari, an installed iOS app and private browsing; that check goes with the iOS install test.

Two requirements come with it, both found in the measurement:

1. **The content security policy must allow WebAssembly:** `script-src 'self' 'wasm-unsafe-eval'`. The app's current policy (`default-src 'self'`) blocks SQLite from starting. `'wasm-unsafe-eval'` permits compiling WebAssembly only, not `eval` of strings. The policy must be sent as an HTTP header, because a `<meta>` policy doesn't reach the worker SQLite runs in. Any `<meta>` policy left in `index.html` applies to the page as well and must allow the same.
2. **PowerSync is reached on the app's own origin** (`/powersync`), so `connect-src 'self'` stays as it is.

## Consequences

- The app's policy changes in M2 (PR 9 in the plan), in Caddy, Coolify and `apps/web/index.html` together.
- A future PowerSync release that changes its storage or worker setup is re-measured with `pnpm --filter @spikes/row-sync bench:browser` before it is adopted.
- If PowerSync's license changes again, `pnpm license-audit` catches it, as decision 0006 says.
