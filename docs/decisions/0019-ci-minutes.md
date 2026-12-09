# 0019: Spending fewer CI minutes

- Status: accepted
- Date: 2026-12-07
- Evidence: the org's Actions usage for November and December 2026 (`gh api "organizations/casazium/settings/billing/usage?year=2026&month=12"`); job times of the last twelve CI runs; `.github/workflows/ci.yml`, `turbo.json`, `tools/ci/changed.sh`

## Context

The repository is private, in an organization on GitHub's Free plan. Its Actions minutes come out of 2,000 a month that the org's private repositories share, and minutes past that are billed at $0.006 each. In November this repository used 1,458 minutes, and $8.75 was billed. In the first seven days of December it used 555 of the org's 623 private minutes, nearly all of them on two days of pull requests. At that pace the free minutes run out by mid-month.

A merged pull request cost about 28 billed minutes, plus 30 to 40 more when the formula suite ran:
- every run ran twice: once on the pull request, then again on `main` after the merge;
- each job is billed rounded up to the minute, and the advisory check, which takes seconds, was a job of its own;
- every run tested every package, including the two finished spikes. The row-sync spike also started the PowerSync service, and the editor spike ran its benchmarks in three browsers;
- Playwright's browsers were downloaded on every run.

## Decision

1. **Pull requests are tested; `main` isn't tested again after a merge.** Pull requests merge one at a time onto an up-to-date `main`, so the pull request's run tested the same tree. A weekly run tests `main` in full instead, ignoring every cache, as do runs started by hand.
2. **A newer push to a pull request cancels its older run.**
3. **Pull requests that change only docs or Markdown run nothing.** The Free plan can't require checks on a private repository, so a skipped run leaves nothing waiting.
4. **Turbo replays test results whose inputs haven't changed,** from a cache kept with `actions/cache`. Turbo's default hash covers only a package's own files, so `turbo.json` adds two things:
   - a no-op `fingerprint` task that chains each package's hash through its dependencies;
   - the shared root files (`vitest.shared.ts`, `tsconfig.base.json`, `.nvmrc`, and the test Postgres compose file) as global dependencies.

   Checked before adopting it:
   - a change to `packages/db` re-runs `db`, `sync`, `server`, `web` and `formula`;
   - a change to `packages/editor` re-runs everything that depends on it, both spikes included;
   - a change to `vitest.shared.ts` re-runs everything;
   - reverting a change gives back the same hashes.

   The run summary lists each suite as "ran" or "replayed".

   GitHub keeps a cache saved by a pull request's run for that pull request only. Other pull requests can use only caches saved on `main`, which now means the weekly run and runs started by hand. So a new pull request replays against `main` as it was at the last such run: suites whose inputs haven't changed since then are replayed, and the rest run. Later pushes to the same pull request replay against its own earlier runs.
5. **PowerSync starts only when the row-sync spike's tests will run,** which turbo's dry run tells.
6. **The editor spike's browser benchmarks run only when the editor, the schema or the spike changed,** or weekly. Firefox is installed only for them.
7. **Playwright's browsers are cached** per lockfile.
8. **The advisory check is a step of the check job,** not a job of its own.
9. **The browsers' system libraries are cached too** (decision 0042), with a fallback mirror.

The formula suite keeps its own rule (PR #18): it runs when its inputs change, weekly, or by hand. Its rule and the benchmarks' rule share `tools/ci/changed.sh`.

## Consequences

- A typical pull request should cost about 8 to 10 minutes instead of about 28. The free 2,000 then cover this repository at its current pace. The first runs after this change confirm the figure; if they don't, this record is revised.
- A change that breaks `main` without breaking its pull request can't happen while pull requests merge one at a time onto an up-to-date `main`. If that changes, for example with a merge queue or with stale branches merged, put back a run on pushes to `main`.
- The cache that new pull requests start from is up to a week old, so after a merge that changes widely used packages, the next pull requests re-run more than they would with a fresh cache. Starting the workflow by hand on `main` (Actions → CI → Run workflow) refreshes it, at the cost of one full run.
- A test that reads something turbo doesn't hash could be replayed after that thing changed. Such inputs include environment variables, files outside its package and its dependencies, and the Postgres image. The weekly run ignores the cache and catches it within a week. Add such a file to `globalDependencies` when you find one.
- **Not done here; the user's to decide:**
  - a spending budget on the org's Actions billing;
  - a self-hosted Linux runner, for example on a Coolify server. It needs at least 4 GB of memory and Docker for the e2e job's service container, and it would make these minutes free.
