# 0029: The members screen

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/workspace/Members.tsx`, `apps/web/src/rows/writes.ts` (`memberWrites`), `apps/web/src/workspace/Workspace.tsx`, `apps/web/src/workspace/Workspace.members.test.tsx`, `apps/web/e2e/members.spec.ts` (M2 PR 11a)

## Context

[m2-sync.md](../design/m2-sync.md) PR 11 asks for a share dialog, a members screen, moving pages in and out of Private, and the guest's view of the sidebar. That is four pieces of interface, so PR 11 is split into 11a to 11d, each leaving the app working; this is 11a, the members screen. The server has taken role changes and removals through `POST /api/sync/upload` since PR 8b ([decision 0021](0021-shares-and-members-writes.md)), and invites through `POST /api/invites` since PR 5a. Until now nobody could do either from the app; an owner had to use the admin command.

## Decision

1. **Owners and admins get a members screen at `/members`,** linked from the sidebar's footer. It lists everyone in the workspace, owners first, then admins, members and guests, each by name. Others who open the address see a sentence saying who manages members.
2. **Role changes and removals are written on the device** and reach the server through the upload queue, like page writes ([decision 0027](0027-writes-through-the-queue.md)). `workspace_member` now tracks metadata; a role change is an update of `role`, and a removal sets `_deleted`, which PowerSync sends as a DELETE carrying its opId. Both work offline. The server's `roleChange` decides; a refusal goes to the "couldn't save" list, which now names the person and the role ("Making Bo an admin", "Removing Bo from the workspace") and uses words about a person where a page's would be wrong.
3. **The screen leaves out only what the server would refuse:** admins don't change or make owners, and nobody changes or removes themselves here. Leaving a workspace, and an owner stepping down, can come later.
4. **A removal is confirmed first,** saying what the person loses and that their Private pages are kept for 30 days.
5. **Invite links let one person in** (`uses: 1`) and last the server's default time. An invite made with no use limit works for anyone holding the link until it expires, which is too much for an owner's or admin's link passed on by mistake. A link for a whole team can come later if partners ask. Making a link needs the network, and the screen says so offline. The link can be copied where the browser offers a clipboard.
6. **The app follows the person's own role.** It reads their membership row with the rest of the workspace, so a member made an admin gets the Members link without reloading, and an admin made a member loses the screen. The role from the account read at load is only the starting point.
7. **The "keep" choice for a removed person's links moves to PR 12.** No link can be made before PR 12, so there is nothing to keep yet.

## Consequences

- Owners no longer need the admin command to invite people or change roles; it stays for a workspace's first owner.
- The members list shows names only. Email addresses aren't synced, and two people with the same name look alike until profiles carry more.
- Invites can't be listed or revoked from the app yet; the admin command still revokes one.
