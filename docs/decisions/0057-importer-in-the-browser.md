# 0057: The importer runs in a browser too, and a parity test holds it to Node's results

- Status: accepted
- Date: 2026-12-10
- Evidence: `packages/import/src/workers.ts`, `pool.ts`, `browser-pool.ts`, `node.ts`, `browser.ts`, `hash.ts`, `hash.browser.ts`, `worker/browser.ts` and their tests; `apps/web/vite.import.ts`, `apps/web/parity/`, `apps/web/playwright.parity.config.ts`; the `parity` step in `.github/workflows/ci.yml`
- Plan: [the import check](../design/import-check.md), PR 1 of 3

## Context

The import check reads a team's export in their own browser and sends nothing anywhere. The importer was written for Node: its parse pool used `node:worker_threads` and ids were hashed with `node:crypto`. Everything else (the readers, the intermediate form, the report) already ran anywhere. The check is only worth showing if it gives the same answer the real import will, so the browser build must give byte-for-byte the bundle Node gives.

## Decision

- **One pool, two hosts.** `workers.ts` holds the queue, the per-file deadline and replacing a dead worker. Node's `pool.ts` makes worker threads with memory and stack limits; `browser-pool.ts` makes module Web Workers, one by default, and has only the deadline and a worker's death as backstops, since a browser can't cap a worker's memory. The import check's size profile (PR 2) keeps browser inputs small instead.
- **`importWith(host, …)`** is the importer; `@workspace/import` keeps `importFiles` on Node, and `@workspace/import/browser` exports the browser's `importFiles` and the report functions.
- **Hashing through a conditional import.** `#hash` resolves to `hash.ts` (Node's crypto) by default and to `hash.browser.ts` under the `browser` condition. The browser file uses `@noble/hashes` 2.5.0 (MIT, already in the lockfile through Better Auth; no new license). Strings are hashed as UTF-8 with lone surrogates as U+FFFD, as Node does, which the hash tests check.
- **Build settings in one place.** `apps/web/vite.import.ts` refuses any `node:` import in a browser build, and points `decode-named-character-reference` at its table build rather than the DOM build, which a worker can't use and which would tie entity decoding to the engine.
- **A parity test.** `pnpm --filter @workspace/web parity` builds a small harness with those settings, serves it with `vite preview` and, in Chromium, WebKit and Firefox, compares the browser's bundle with Node's as JSON: every golden workspace, refused and approximate files, and cases written for where engines could differ (NFC and NFD names, ignorable characters, entities, deep nesting).
- **CI runs it** in the e2e job (since [decision 0127](0127-a-ci-job-for-each-browser.md), desktop Chromium's) when the importer, the editor schema, the fixtures, the harness or the lockfile changed, and weekly. Firefox is installed for those runs.

## Options considered

| Option | Why not |
| --- | --- |
| Web Crypto's `crypto.subtle.digest` | Asynchronous, so hashing would change every caller's shape, and it isn't available on plain `http://` pages other than localhost. |
| A hand-written SHA-256 | Ours to get right and keep right, for no gain over an audited MIT library we already ship. |
| Polyfilling `node:` modules in the bundle | Hides what the browser build pulls in; the plugin makes any such import a build error instead. |
| Comparing only the fidelity score across engines | A matching score can hide different ids or text; comparing the whole bundle can't. |

## Consequences

- Each new reader dependency must build for the browser, and the parity test must still pass.
- Firefox didn't start inside the local command sandbox used to write this PR (it couldn't make its profile folder); Chromium and WebKit passed locally, and CI covers Firefox.
