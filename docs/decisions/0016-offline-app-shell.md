# 0016: Offline app shell and local page copies

- Status: accepted; the worker's versions and caches changed by [decision 0072](0072-favorites-and-installed-app.md)
- Date: 2026-11-26
- Evidence: [M1 plan](../design/m1-editor.md) step 8; `apps/web/src/offline`; decision [0014](0014-m1-editor-dependencies.md) (`y-indexeddb`)

## Context

M1's step 8 makes the editor usable offline:
- the app loads without a network;
- a page opens at once from a copy kept on the device;
- edits made offline reach the server later.

The plan named `vite-plugin-pwa` for the app shell. Every local copy must be keyed by user and schema version, deleted on revocation and sign-out, and validated before it is mounted.

## Options

| Need | Option | License | For | Against |
| --- | --- | --- | --- | --- |
| App shell | `vite-plugin-pwa` 2.0 with `workbox-build` 7.4 | MIT | Mature; manifest and update flows | `workbox-build` brings Babel, Rollup plugins and dozens of build-time packages, all to precache two files |
| App shell | **Our own worker** (`src/offline/sw.ts`) and a small Vite plugin that injects the list of built files | Ours | About 60 lines; no new dependencies; easy to audit; tested as plain functions | We maintain cache versioning ourselves |
| Page copies | **`y-indexeddb` 9.0.12** (already in 0014) | MIT | Made for Yjs; incremental writes | Unmaintained since 2023 (accepted in 0014) |
| Test double for IndexedDB | **`fake-indexeddb` 6.2.8** (tests only) | Apache-2.0 | A full IndexedDB in Node, so the purge and copy code is tested for real | None |

## Decision

1. **Our own service worker.**
   - It precaches the built files under a cache name derived from their hashed names, and deletes older caches when it activates.
   - Navigations go to the network first, falling back to the cached shell offline. Built files come from the cache.
   - It never touches `/api` or `/sync`, so no workspace data enters the cache.
   - It registers only in built apps.
2. **Page copies** in IndexedDB through `y-indexeddb`, named `fw1:<user>:<schema fingerprint>:<page>`. `schemaFingerprint()` in `packages/editor` hashes the schema's nodes, marks, content expressions and attributes.
   - A copy is validated with `parseDoc` before mounting; an invalid one is deleted and the server's body loads instead.
   - Copies made under another schema are deleted when the workspace opens.
   - A user's copies are deleted on sign-out, and a page's copy when the server revokes access (4403).
3. **The first paint** comes from the local copy, after validation, through ProseMirror's `DOMSerializer`. No HTML is stored or parsed, which meets the plan's rule that the first paint is never built from strings.
4. **A session snapshot** of who is signed in and their page list, in localStorage, lets the workspace open offline. It is deleted on sign-out and when the server answers 401.

## Consequences

- Checked end to end in headless Chromium:
  - sign in and open a page;
  - go offline and reload: the workspace opens from the snapshot and the page from its copy;
  - type offline, then go back online: the edit is Saved, and a fresh browser sees it.
- The Claude desktop app's browser pane doesn't run service workers, so offline checks run in Playwright.
- Local copies are readable by any code on the origin, like any IndexedDB data. Deleting them on sign-out is the protection; the strict CSP keeps third-party code off the origin.
- Still to do (step 8b): recovery for local content the server refuses, and split-and-retry for offline edits over the 8 MB update limit.
- Revisit if we need web push or background sync, where `workbox`'s modules would earn their weight.
