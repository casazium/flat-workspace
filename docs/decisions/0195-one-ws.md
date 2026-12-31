# 0195: Live editing uses the ws in the lockfile

- Status: accepted
- Date: 2026-12-30
- Follows: [0094](0094-security-scans.md) and [0102](0102-ws-in-powersync.md), which did the same for PowerSync's image until [0200](0200-powersync-1-32-4.md)
- Evidence: `apps/sync/src/sockets.test.ts`

## Context

The page service gets its WebSockets from Hocuspocus, which gets them from crossws. crossws ships a copy of ws built into its own files. No update of ours reached that copy, and no scan of the lockfile saw it. crossws 0.4.17 is the newest release.

## Decision

**A pnpm patch makes crossws import `ws`** instead of its copy, in the two files that loaded it (`patches/crossws@0.4.17.patch`), and `packageExtensions` in `pnpm-workspace.yaml` gives it the dependency. The page service then has the one ws that everything else has, 8.23.2 then and 8.23.4 since 2026-12-31, and the dependency check covers it.

- **It can't come undone unseen.** pnpm fails the install when a patch doesn't fit, or when no installed version has it. The tests check that nothing in crossws loads its own copy, and how the server treats peers that haven't signed in.
- **Nothing new to license.** ws is MIT, has no dependencies, and was in the lockfile. The patch is ours, and the copy's code isn't in it.
- **The images need no change:** they copy the whole repository before they install.

## Not chosen

- **Waiting for a crossws release.** There is none to wait for that we know of.
- **Setting up the WebSocket server ourselves.** crossws takes one, but Hocuspocus doesn't pass it on. We'd have to copy its setup, and keep the copy in step.
- **An override of ws.** It changes the lockfile, not a copy inside another package.

## Consequences

- An update of crossws fails the install until its new version is looked at: drop the patch if it no longer has a copy, or has one new enough; otherwise make the patch again.
- A peer that sends more than 60 pings without waiting for the answers is disconnected. Browsers can't send pings, and our own client doesn't.
- The unused copy stays on disk in the package.
- Searched for others on 2026-12-30: Hocuspocus's CommonJS build has a copy, which our service, an ES module, doesn't load; the tests run against what it does load. The rest are in Vite, Vitest and Playwright. Vite and Vitest are in our services' image too, as Better Auth's optional peers ([the security review](../security-review.md)), but are test and build tools.
