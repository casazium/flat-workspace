# 0028: The Private section and switching workspaces in the web app

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/rows/queries.ts`, `apps/web/src/rows/writes.ts`, `apps/web/src/workspace/Workspace.tsx`, `apps/web/src/workspace/Workspace.private.test.tsx`, `apps/web/e2e/private.spec.ts` (M2 PR 10c)

## Context

[m2-sync.md](../design/m2-sync.md) gives each member a Private section: pages with `scope = 'private'` that only their owner sees, not owners or admins either. The server has enforced it since PR 8a, and PowerSync sends a member's Private pages only in their own bucket (`own_rows`, [decision 0023](0023-powersync-streams.md)). Since PR 5b the app has opened the workspace it opened last on the device, or the account's first, with no way to change it. This pull request adds both to the web app. Moving pages into and out of Private is PR 11's, with the reasons a move is refused.

## Decision

1. **The device's `page` table alone says what is Private.** Nobody else's Private pages ever reach the device, so `scope = 'private'` picks out the reader's own; the device needs no `owner_id`. The sidebar reads them with their own query (`PRIVATE_SQL`), which leaves out pages under a trashed page as the workspace's list does.
2. **A Private section under the workspace's pages,** for members, admins and owners; guests have none. It has its own "New private page" button and a line saying whose pages these are while it is empty. A Private page shows "Private: only you can see this page." above its text.
3. **A new page is in its parent's section,** as the server requires. `create` reads the parent's scope on the device; the section asked for places a top-level page, and a subpage whose parent the device doesn't hold. Top-level pages of both sections take sort keys from one order, so a page moved between sections later keeps a key no other page has.
4. **The trash lists Private pages too, marked "Private",** since a restore puts them back in the Private section.
5. **Switching reads another workspace from the same rows database.** The signed-in person's database holds every workspace they are in, so a switch changes which workspace is read, the workspace named on sync-token requests (`useWorkspace`) and the one opened next time on this device; it works offline. The role comes from the device's membership row, not the account read at load. The switcher is a `select` in the sidebar's header, shown only when the account is in more than one workspace. Switching closes the trash, clears an error, and goes to the workspace's start, and nothing of the previous workspace shows while the next one's rows are read.
6. **Removed from a workspace, with others left,** the "No longer in" screen offers to open each of them.

## Consequences

- An account's Private pages and every workspace's pages share one device database, as before; signing out still deletes it whole.
- A link to a page in another of the account's workspaces says the page isn't in this workspace. Opening it in its own workspace automatically can come later.
- An end-to-end test of the 10b writes waited only for a rename on the device before going offline, so under load both renames could be refused; it now waits for the server to have the first one.
