# 0106: main is protected, and CI reports on every pull request

- Status: accepted
- Date: 2026-12-19
- Evidence: `.github/workflows/ci.yml` (the `changes` job, and `needs: changes` on the jobs it gates); `tools/ci/changed.sh` (`EXCLUDE`); main's branch protection in the repository's settings.
- Found by: the CAIQ draft (CCC-03.1), which asks whether changes reach production only through a controlled process.

## Context

- Staging deploys from main on every merge, so main is what the beta runs.
- main had no branch protection. The owner is the repository's only collaborator, and merges through pull requests, but nothing stopped a direct push, a force-push or a merge with CI failing.
- CI ran only when a pull request changed something besides docs (`paths: ["**", "!docs/**", "!**/*.md", "fixtures/**"]`). A required check that never starts waits forever, so with that filter, requiring the checks would have blocked every docs-only pull request.

## Decision

- **main's branch protection,** applied to admins too:
  - changes reach main only through a pull request (no approval required: one person can't review their own work);
  - no force-pushes, and main can't be deleted;
  - once this change is merged, every CI job that runs on a pull request is a required check: `changes`, `check`, `secrets`, `dependencies`, `images`, `backups`, `scanner`, `formula`, `e2e` and `e2e-phone`. `zap` runs weekly and by hand, so it isn't required. (Since [decision 0127](0127-a-ci-job-for-each-browser.md), `e2e` and `e2e-phone` stand for the four browser jobs, which aren't required by name.)
- **CI runs on every pull request.** A first job, `changes`, says whether anything besides docs changed (Markdown outside `fixtures/`, and `docs/`). The jobs that test code need it and are skipped when only docs changed; GitHub counts a skipped job as passed, so docs-only pull requests can still merge. The jobs skip only on `changes` saying "false": if `changes` fails, they run anyway, so a broken decision can't let a change merge untested. `changes` is required too.
- **Renames count on both sides** (`git diff --no-renames`): code moved into `docs/` or renamed to `.md` still runs the tests. A bad `EXCLUDE` pattern fails the run rather than excluding everything.
- **The secrets scan runs on docs-only pull requests too:** a secret pasted into a document is as public as one in code.

## Consequences

- A docs-only pull request now starts two short jobs, the decision and the secrets scan (gitleaks over the whole history), where it started none.
- Nothing merges to main with a failing check, the owner included. A broken main needs a pull request to fix, like any change.
- The weekly run is unchanged: it tests everything.
