# 0030: The share dialog

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/workspace/ShareDialog.tsx`, `apps/web/src/rows/writes.ts` (`shareWrites`), `apps/web/src/rows/queries.ts` (`SHARES_SQL`), `apps/web/src/workspace/Workspace.share.test.tsx`, `apps/web/e2e/share.spec.ts` (M2 PR 11b)

## Context

The server has taken shares through `POST /api/sync/upload` since PR 8b ([decision 0021](0021-shares-and-members-writes.md)): `setShare` needs edit access to the page and the "share" right (members and above), refuses Private pages, and shares only with people in the workspace. Owners, admins and members already see and edit every workspace page, so a share matters only to a guest. Since PR 11a an owner or admin can invite a guest, but nobody could share a page with them from the app.

## Decision

1. **Members and above get a Share button on workspace pages.** Private pages have none, since the server refuses to share them, and guests have none, since they can't share.
2. **The dialog offers guests only.** It says that everyone in the workspace except guests already sees and edits the page. With no guests yet, it points an owner or admin at the members screen and tells a member that an owner or admin can invite one.
3. **Shares are written on the device and uploaded,** like role changes ([decision 0029](0029-members-screen.md)). `page_share` now tracks metadata: a new share is an insert (a PUT of page, person and level), a level change is an update of `level` alone, and stopping sets `_deleted`. All of them work offline. A refusal goes to the "couldn't save" list, which names the page and the person ("Sharing “Plan” with Gus (can edit)"). A refused share's `invalid` is explained as "The page is Private, or they aren't in the workspace any more", since those are the only reasons the server gives it.
4. **Shares from pages above are shown, but read only.** A guest's access to a page is the highest level shared on it or any page above it, so the dialog lists those shares with the page they come from. They're changed on that page. A guest with view from above can be given edit here.
5. **A share that no longer does anything stays visible and can be stopped.** That covers a person who became a member, or one who left the workspace while the share was kept.
6. **The "couldn't save" list finds a person by user id,** which a membership's and a share's row id both begin with.

## Consequences

- An owner can now invite a guest and share pages with them without the admin command.
- A removed guest's refused share reads "with someone": their membership leaves the device with them, as for a refused removal.
- The guest's own view of the sidebar, and their writes, are still PR 11d. Until then a guest sees shared pages read-only, as since PR 10a.
- If a device holds parent links that loop (the server refuses these, but a device can hold one mid-sync), the dialog's query still lists each page above once, at its nearest depth. It stops climbing at a depth of 1,000.
