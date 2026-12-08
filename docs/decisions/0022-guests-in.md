# 0022: Guests join by invite, a join takes the access lock, and Private pages are purged daily

- Status: accepted
- Date: 2026-12-07
- Evidence: `apps/server/src/accounts.ts`, `app.ts`, `auth.ts`, `private.ts` and their tests, and `upload/concurrent.test.ts` (M2 PR 8c)

## Context

PR 8b made shares, roles and removals writable, so guests can now be given what they may see. Until now, invites for guests were refused and the API refused guests everywhere. Three things were left for 8c ([m2-sync.md](../design/m2-sync.md), PR 8):

- letting guests in;
- deleting a removed member's Private pages after 30 days (decision 6);
- the concurrent property test.

The plan also listed the 500-workspace cap on joining, but PR 5a already enforces it under a per-account lock, and `accounts.test.ts` tests it.

## Decision

1. **Owners and admins can invite guests,** through the API and the admin CLI, like any other role (`canInvite` already allowed it).
2. **A guest gets `/api/me`, `/api/members`, a sync token and the upload endpoint, but not M1's page routes.**
   - Those routes list and write every page in a workspace, so they still answer a guest 403. The message says that guests will see their pages once the app reads synced rows, which happens in PR 10a.
   - A guest's token names only the user, as everyone's does since PR 6a. `apps/sync` opens only the pages shared with the guest.
   - `/api/members` filters through `visibleMembers`, so a guest sees owners, admins, members and themselves, but never another guest.
   - M1's members aren't accounts. They stay visible to everyone, for mentions, until PR 13.
3. **A join is an access change.**
   - Redeeming an invite takes the account's lock, then the workspace's access lock, always in that order. Nothing takes an account's lock while holding a workspace's, so the two locks can't deadlock.
   - A removed person's shares are kept ([decision 0021](0021-shares-and-members-writes.md)). So when a guest comes back, the join rebuilds their guest rows from those shares, in the same transaction.
   - If that would break a guest-table cap, the join is refused with 409 and nothing changes.
   - Someone who comes back as a member gets no guest rows.
4. **The purge runs daily in the server process,** beside the ledger's pruning. There is no jobs table and no new service.
   - The purge deletes Private pages one workspace at a time, under that workspace's access lock, and checks the removal again under the lock. A re-invite redeemed at the same moment either brings the pages back or finds them gone.
   - Bodies, updates and history go with their pages by cascade.
   - Nothing else refers to a Private page, because it can't be shared or linked.
   - `apps/sync` gets no notice: the owner lost access when they were removed.
5. **The concurrent test gives the race every chance.**
   - Each random pair of changes starts while a third connection holds the workspace's access lock, and both are released together. With the lock they run one after the other. Without it they read the same state side by side.
   - The writers are uploads (pages, shares, roles and removals), M1's REST page routes, and invite redemption.
   - After each pair, the guest table must equal the oracle, and no page may be its own ancestor.
   - Separate tests check that the REST routes and redemption wait for the lock. Random pairs can't show this for the REST routes, because those recompute guest rows from whatever state they find.

## Consequences

- **Guests can join now, but the web app shows them no pages until PR 10a.** Until then, invite guests only in tests.
- **Joining a workspace that has shares** reads the whole workspace once, as an upload does.
- **A removed member's Private pages can last up to a day past 30 days,** and longer while no server is running.
- **Removing the lock from any writer fails a test.** For uploads, the random pairs and the cycle test fail. For REST writes, redemption and the purge, their lock tests fail.
