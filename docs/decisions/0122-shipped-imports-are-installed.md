# 0122: What ships imports only what production installs

Date: 2026-12-21. Status: accepted.

## Context

The app image installs with `--prod` ([decision 0094](0094-security-scans.md)), so development packages aren't in it. The workspace import ([decision 0119](0119-importing-a-workspace-export.md)) made `apps/server` import `yjs`, which its `package.json` listed only under `devDependencies`. Every test passed, since tests install everything, and the server stopped at start on staging: "Cannot find package 'yjs'".

## Decision

- `yjs` is one of `apps/server`'s `dependencies`. It was already installed and licensed for `apps/sync` and `packages/editor`; nothing new ships.
- `pnpm boundaries` also checks every source file of `apps/` and `packages/` that isn't test code:
  - each package it loads must be in its own `package.json`'s `dependencies` (optional and peer ones count);
  - it can't load test helpers (`testing`, `testkit`, `harness`, `fuzz`, `bench/`), which may use development packages.
- Imports are read with TypeScript's parser, already a development dependency: `import type` is erased and allowed, while `import { type A }` still loads its module and counts.

## What it doesn't cover

- A module named at run time (`import(name)`) isn't seen.
- Starting the built image in CI would find other start-up faults too. The image is built on a pull request only when its inputs change, and building it on every one would add minutes, so the static check comes first.
