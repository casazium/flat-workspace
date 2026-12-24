# 0147: Each browser's tests are shared between two or three CI jobs

- Status: accepted
- Date: 2026-12-24
- Follows: [0127](0127-a-ci-job-for-each-browser.md), which named this as the next step
- Evidence: `tools/advisories/src/ci-browsers.test.ts`; `.github/workflows/ci.yml` (`e2e-browsers`); run 51666700039, the times below

## Context

A pull request that changed code took 28 minutes to check, and that was how long the slowest browser job took. The jobs run side by side:

| Job | Took |
| --- | --- |
| `e2e (webkit-phone)` | 28 min, 26.5 of them tests |
| `e2e (webkit)` | 22 min |
| `e2e (chromium-phone)` | 19 min |
| `e2e (chromium)` | 16 min |
| `check` (every other test) | 13 min |

## Decision

- **WebKit's projects run in three jobs each and Chromium's in two,** with Playwright's `--shard`. Each job still has its own runner, Postgres and PowerSync. Every test runs in every browser and size, as before.
- **The share is by count, which is even enough.** In that run, thirds of the slowest project's tests took about 11, 8 and 7 minutes.
- **The matrix names every job,** as project, share and number of shares, and the job's name says the same: `e2e (webkit-phone 2/3)`. The list of tests a job runs is what `playwright test --project webkit-phone --shard 2/3 --list` prints.
- **The extras run in `chromium 2/2`,** one of the shortest.
- **A test reads the matrix:** each project has every share from 1 to its number once. A share left out would skip its tests with every check green.
- **`e2e` and `e2e-phone` stay as the gates,** unchanged, so branch protection needs no change.

## Options considered

- **More shares.** `check` takes 13 minutes, so more would shorten nothing yet. It could be split next.
- **More workers in one job.** They share one stack on one runner, as 0127 says.
- **Fewer browser tests on a pull request.** WebKit's are the slowest, and have found real faults; iPhones use that engine.
- **A share by measured time.** Playwright has none built in, and the times would need keeping up to date.

## Consequences

- The slowest job should take about 13 minutes. A change to the workflow, the lockfile or the formula package also runs the formula suite, which takes about 19.
- A pull request runs ten browser jobs instead of four, each with about a minute and a half of setup. That is free while the repository is public; 0019's reasons would apply again if it became private.
- GitHub limits how many jobs an account runs at once, so two pull requests checked together may wait for each other.
- After a failure, "Re-run failed jobs" repeats a half or a third of one browser's tests.
