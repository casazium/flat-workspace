# 0202: PowerSync's own advisories are checked too

- Status: accepted
- Date: 2026-12-31
- Follows: [0018](0018-m2-dependencies-and-providers.md) (the same check of Better Auth's), [0200](0200-powersync-1-32-4.md)
- Evidence: `tools/advisories/src/index.test.ts`; the step in `.github/workflows/ci.yml`

## Context

PowerSync's service is a container image. Its makers publish advisories in its repository, naming the npm packages inside the image. One of 24 December 2026 covered 1.29.1, which we used until [decision 0200](0200-powersync-1-32-4.md). It didn't apply to how we use it, but none of our scans mentioned it, and we read of it elsewhere:

- The packages aren't in our lockfile, so osv-scanner doesn't see them.
- Trivy sees them, but is asked for high and critical findings, and this one is medium. The public databases didn't have it either, nor two others from September.

## Decision

The step that checks Better Auth's advisories on every CI run and every week also checks PowerSync's, from three repositories:

- **The service,** by the versions of PowerSync's packages in the image. `tools/advisories/src/powersync-image.json` lists them, made by a script beside it.
- **The client packages and their SQLite,** by the versions in `pnpm-lock.yaml`. Those two repositories have no advisories yet.

CI fails when:

- an advisory covers a version we use, whatever its severity;
- the Dockerfile is built on another version than the list was made from;
- an advisory has a range that can't be read, or is about the service and names no npm package. Someone then reads it. Passing it over would be the silence this is meant to end;
- a repository's advisories can't be read. The others are still reported.

## Alternatives considered

- **Asking Trivy for medium findings too.** It would still wait for the public databases, and bring in every medium finding of the system packages.
- **Watching the repositories by email.** It depends on someone reading the mail.
- **Every supplier's repository.** Most of what we use is in the lockfile, where osv-scanner sees it. These hold sign-in and everyone's rows.

## Consequences

- An upgrade of PowerSync's image has one more step, making the list again. CI says so if it is forgotten.
- An advisory that can't be decided, or one that covers our version but not our use of it, keeps CI red until the check is changed. There is no list of exceptions, as none is needed yet.
- Four requests to GitHub at once instead of one, about a second in all.
