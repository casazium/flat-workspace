# 0001: Foundation tooling

- Status: accepted
- Date: 2026-11-22

## Context

The proposal (docs/research/proposal-v3.md, "Architecture and stack") fixes one language across client and server and a CI-enforced license allowlist. The week-0 scaffold needs a package manager, a task runner, a compiler, a test runner and a schema library.

## Options and licenses

Licenses were confirmed by `pnpm license-audit` on 2026-11-22 (57 packages, all allowed).

| Choice | Version | License | Why |
| --- | --- | --- | --- |
| pnpm (via corepack, pinned in `packageManager`) | 10.34 | MIT | Workspaces, strict node_modules, `pnpm licenses list --json` for the audit |
| Turborepo | 2.11 | MIT | Task graph and caching across packages |
| TypeScript | 5.9 | Apache-2.0 | One language across client and server |
| Vitest | 3.2 | MIT | Fast tests; works with Vite, which the web client will use |
| Zod | 4.1 | MIT | Runtime schemas for blocks, properties and views |
| @types/node | 24 | MIT | Node 24 is the runtime floor |

## Decision

- Node 24 or later, running TypeScript directly through type stripping. Tools have no build step; code uses only erasable syntax and `.ts` import extensions.
- TypeScript 7 and Vitest 5 were available at install time. Stay on 5.9 and 3.2 until the editor and sync spikes are done, then upgrade in one change.
- pnpm's build scripts stay blocked by default (`pnpm approve-builds` to allow one). esbuild's script is blocked; Vitest works without it.

## Consequences

- Contributors run `corepack enable` once so `pnpm` is on PATH; Turborepo needs the binary.
- Every later dependency gets its own record before it is added.
