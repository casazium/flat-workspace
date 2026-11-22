# 0002: Test coverage and the testing policy

- Status: accepted
- Date: 2026-11-22

## Context

Testing is a firm requirement: every unit needs positive and negative tests, and coverage must be enforced. We need a coverage tool, thresholds, and a check that the rules are followed.

## Options

| Option | License | For | Against |
| --- | --- | --- | --- |
| @vitest/coverage-v8 | MIT | Uses V8's built-in coverage; fast; same version line as Vitest | Branch counts are approximate compared with instrumentation |
| @vitest/coverage-istanbul | MIT | Precise instrumentation | Slower; instruments every file |

## Decision

- Use `@vitest/coverage-v8` at the same version as Vitest (3.2.7).
- Thresholds in `vitest.shared.ts`: 90% lines, statements and functions; 85% branches. Every package re-exports the shared config and runs `vitest run --coverage`.
- `pnpm test-policy` fails CI when a test file lacks a `describe("positive")` or `describe("negative")` suite, when a package with source has no tests or skips coverage, or when a threshold drops below the floor.
- Process entry points (`src/bin.ts`) are excluded from coverage. They hold no logic: they call a tested function, print its output and set the exit code.
- **License policy change:** add BlueOak-1.0.0 to the allowlist. The coverage tool pulls in five packages under it (jackspeak, minimatch, minipass, package-json-from-dist, path-scurry). The Blue Oak Model License 1.0.0 is OSI-approved and permissive, with obligations no heavier than MIT's. Counsel should confirm it in the week-0 license review.

## Consequences

- New code can't merge without tests on both paths and adequate coverage.
- Code that is hard to test must be restructured (inject I/O, keep entry points thin) rather than excluded.
