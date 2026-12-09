# 0042: Installing the browsers' system libraries in CI

- Status: accepted
- Date: 2026-12-09
- Evidence: two runs of the `e2e` job for pull request #55 (run 48389406664, attempts 1 and 2), both cancelled at the job's 20 minutes inside `playwright install --with-deps`; the same step took 2 minutes on #54 an hour earlier. `tools/ci/browser-deps.sh`, tried in `ubuntu:24.04` containers.

## Context

The `e2e` job installs Playwright's browsers and the system libraries they need. The browsers are cached per lockfile (decision 0019); the libraries, 177 MB of Ubuntu packages, mostly WebKit's media libraries, were downloaded from the runner's Azure mirror on every run.

On 2026-12-09 that mirror sent them at about 150 KB/s. Both attempts of one run spent the whole job downloading, and the tests never ran. The download never paused long enough for apt's own timeout (120 seconds without data), and apt has no minimum speed, so a stricter timeout wouldn't have helped.

## Decision

`tools/ci/browser-deps.sh` installs the libraries:

1. **The packages are cached.** apt downloads into `~/apt-archives`, which `actions/cache` restores before and saves after. A run then downloads only packages that changed. apt's own directory isn't used, because images may empty it after each install (Ubuntu's Docker image does). The key names the runner image, the lockfile and the browsers, so each new image saves a fresh set; any older set is restored first.
2. **Each attempt has five minutes.** When one runs out or fails, the script stops apt, finishes any half-done dpkg, and points apt at `archive.ubuntu.com` in place of the Azure mirror for the next attempt. Packages already downloaded are kept, so a retry carries on from them. After two attempts the step fails, and a step limit of 12 minutes stops it in any case.

Caches follow decision 0019's rule: a pull request's run saves for that pull request only, and other pull requests read what `main`'s weekly and manual runs saved. So a new pull request may still download everything until the weekly run has saved a set; it then has the fallback mirror.

Checked in `ubuntu:24.04` containers:
- with no browsers, the script prints its usage and exits 2;
- an install that never finishes times out in both attempts, switches the mirror list to `archive.ubuntu.com`, and fails;
- one that is slow only on the Azure mirror succeeds on the second attempt;
- a real install with an empty cache keeps its packages;
- a fresh container with that cache downloads 0 B.

## Consequences

- When the mirror is slow, a run costs at most about 12 minutes there and then fails or recovers, instead of being cancelled at 20 minutes with nothing tested.
- The cache uses about 200 MB of the repository's 10 GB of Actions cache.
- If Ubuntu renames the Azure mirror, the fallback stops working, while the cache still does. The warning in the job log says when an attempt ran out.
