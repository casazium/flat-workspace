# 0127: A CI job for each browser

- Status: accepted; each project now runs in two or three jobs ([0147](0147-browser-tests-in-shares.md))
- Date: 2026-12-22
- Evidence: the `e2e` and `e2e-phone` jobs of runs 50958069289 and 50965164062; `.github/workflows/ci.yml` (`e2e-browsers`, `e2e`, `e2e-phone`); `tools/advisories/src/ci-browsers.test.ts`
- Changes: the job layout in [0076](0076-phones.md) ("The whole suite at 375 px") and [0057](0057-importer-in-the-browser.md) ("CI runs it"). The required checks of [0106](0106-branch-protection-and-ci-on-every-pr.md) keep their names.

## Context

The end-to-end tests ran in two jobs, desktop and phone, each in Chromium and then WebKit, with a limit of 40 minutes. The suite has grown with the product:

| | A usual runner (50958069289) | A slow one (50965164062) |
| --- | --- | --- |
| Desktop tests | 28 min | 36 min |
| of which Chromium, about | 11 min | 14 min |
| of which WebKit, about | 17 min | 22 min |
| The whole desktop job | 33 min | cancelled at 40 min, every desktop test passed |

The phone's tests took 36 minutes in the first of those runs, with one failure (a real fault, fixed in that pull request). So a slow runner alone could fail a pull request. The share of each browser is estimated from the times of the progress lines, since CI prints dots.

## Decision

- **One job, `e2e-browsers`, runs as a matrix of four,** one for each Playwright project: `chromium`, `webkit`, `chromium-phone` and `webkit-phone`. Each has its own runner, Postgres and PowerSync, so nothing is shared between them. One failing doesn't stop the others.
- **Desktop Chromium's job also runs the extras:** the editor spike's benchmarks, the importer's parity test (both still only when what they cover changed) and the import check page. Chromium's tests are the shorter ones, and the extras take about 4 minutes.
- **`e2e` and `e2e-phone` stay, as gates.** Branch protection requires those names. Each now needs the matrix and passes only if its result is `success`. Both cover all four browsers, because GitHub gives a matrix one result; the job that failed is named beside them.
- **The gates run even when a run is cancelled** (`always()`). GitHub counts a skipped check as passed, so a gate that skipped then could let an untested change merge. They skip only when only docs changed, as before.
- **A test reads the workflow** (`ci-browsers.test.ts`): every Playwright project is in the matrix, the extras run once, and each gate's own script passes on `success` and fails on anything else. That package now lists the workflow and Playwright's configuration as turbo inputs. Without that, a change to the workflow alone could replay an old pass, which was also true of the test that checks pinned actions (decision 0111).

## Options considered

- **A higher limit.** One line, but the wait for CI stays at 33 to 40 minutes and grows with every spec.
- **More workers in one job.** The tests share one stack on one runner, so more of them at once would slow each other. Not measured.
- **Playwright's shards.** An even split by count rather than by browser, so a failure is named by a number instead of a browser. Worth adding to WebKit's jobs when they pass about 30 minutes.
- **A gate for each size.** That takes two matrix jobs with the same steps written twice, as before.

## Consequences

- The slowest job should take about 20 minutes, or 25 on a slow runner, of its 40.
- A pull request runs four browser jobs instead of two, and two short gates. Each browser job repeats about a minute and a half of setup. Minutes are free while the repository is public; decision 0019's reasons would apply again if it became private.
- After a failure, "Re-run failed jobs" repeats one browser instead of two, and the gates.
- A failed job's traces are in `e2e-traces-<project>`.
