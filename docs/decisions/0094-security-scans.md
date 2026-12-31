# 0094: Security scans, slimmer images and the review's fixes

- Status: accepted
- Date: 2026-12-17
- Evidence: `.github/workflows/ci.yml` (jobs `secrets`, `dependencies`, `images`, `zap`); `.gitleaksignore`, `osv-scanner.toml`, `.trivyignore.yaml`, `tools/zap/`; `deploy/staging/Dockerfile`, `deploy/backup/*.Dockerfile`; `pnpm-workspace.yaml`; [docs/security-review.md](../security-review.md)
- Plan: [M7](../design/m7-beta.md), "The security review", PR 6.

## Context

The plan asks for scans in CI, each with an allowlist that gives reasons, and a self-review against OWASP ASVS 5.0. Until now the only automated check on what we depend on was Better Auth's own advisory list ([decision 0018](0018-m2-dependencies-and-providers.md)). The images had never been scanned.

## Decision

**Four scanners, each run from its own pinned image and none added to the lockfile or shipped:**

| Scanner | License | Image | Runs |
| --- | --- | --- | --- |
| gitleaks | MIT | `ghcr.io/gitleaks/gitleaks:v8.30.1` | Every pull request and the weekly run, over the whole history |
| OSV-Scanner | Apache-2.0 | `ghcr.io/google/osv-scanner:v2.3.1` | Every pull request and the weekly run, on `pnpm-lock.yaml` |
| Trivy | Apache-2.0 | `aquasec/trivy:0.68.1` | The weekly run, and pull requests that change `deploy/`, `powersync/`, a `package.json`, the lockfile or the allowlist; on the five images, built with `--pull` |
| ZAP | Apache-2.0 | `ghcr.io/zaproxy/zaproxy:2.17.0` | Weekly and by hand, baseline (passive) against the staging stack (`tools/zap/scan.sh`) |

- **Each fails on what its allowlist doesn't name.** Every entry says why. Trivy's and OSV-Scanner's entries lapse on a date, at most 90 days out, so an allowed finding is looked at again. Trivy reports high and critical findings that have a fix; the deadlines for acting are in the security review.
- **Not TruffleHog** (AGPL-3.0), even as a separate image: the license policy denies AGPL outright. gitleaks does the same job under MIT.
- **ZAP only weekly:** it builds and starts the whole stack, which takes several minutes. It scans as a visitor who hasn't signed in. An authenticated scan would need a sign-in script and test accounts in CI; it is left for after the beta.
- **gitleaks over the whole history, not the diff:** a secret in an old commit is as public as one in a new one, and the repository is public.

**The images:**

- **Base images follow their minor release** (`postgres:17-trixie`, `caddy:2-alpine`, `node:24-bookworm-slim`), not a patch release, with the operating system's release named where it matters: Postgres's text indexes depend on glibc's collation, so a new Debian release under it is a decision of its own. A patch pin never picked up a fix: Postgres was at 17.6 with fixes out in 17.10 and later. A minor release of these is compatible by their own policies, and the restore drill in CI builds the Postgres and backup images.
- **Every image upgrades its operating-system packages when built** (`apt-get upgrade`, `apk upgrade`).
- **The app image holds production dependencies only**, installed in a stage of their own, on a plain Node image with npm, npx and corepack removed. It used to carry the whole development install, including test tools with critical advisories. The services run with `node` directly, so nothing needs a package manager at run time.
- **PowerSync stays at 1.29.1.** 1.31.1, the newest, has the same findings; they're allowed with reasons, and the ws one lapses early. Since 2026-12-31 it is 1.32.4, which has none of them ([decision 0200](0200-powersync-1-32-4.md)).

**Dependencies:** `cross-spawn` below 7.1.1 is overridden to 7.1.x (MIT, as before) in `pnpm-workspace.yaml`. Vitest 3's advisories are allowed until Vitest 4, which changes how every package's tests run and is a PR of its own.

**The services refuse to start without `NODE_ENV`.** It used to mean development when unset, with the development secrets that are in this repository. Now it must say production, development or test (`runMode` in `packages/tokens`). The images set production; `pnpm dev`, the admin script and the e2e stack set development.

## Consequences

- A new advisory in something we depend on can fail CI on an unrelated pull request. That is intended: it is fixed or allowed with a reason, in a PR of its own, the same day.
- The weekly run catches advisories published since the last change.
- Building the images takes several minutes, so pull requests that change nothing in them skip it; the weekly run always builds and scans them. A new advisory in the lockfile can still fail an unrelated pull request through OSV-Scanner, which is quick; that is intended.
- Anyone running a service from source sets `NODE_ENV` or uses the package scripts, which do.
