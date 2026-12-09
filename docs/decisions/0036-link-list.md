# 0036: The workspace's list of links, its switch, and keeping a removed person's links

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/web/src/links/WorkspaceLinks.tsx`, `apps/web/src/workspace/Members.tsx`, `apps/web/src/workspace/Workspace.tsx` (`LINKS_PATH`), `apps/web/src/rows/writes.ts` (`metadata`, `memberWrites`, `workspaceWrites`), `apps/web/src/rows/queries.ts` (`WORKSPACE_LINKS_SQL`), `apps/web/src/rows/schema.ts` (M2 PR 12d)

## Context

12a–12c let members make, revoke and open read-only links ([decisions 0033](0033-links-as-rows.md), [0034](0034-link-viewing.md), [0035](0035-link-page.md)). The server already accepts a workspace's `links_enabled` switch and a removal or role change carrying `keepLinks` (`packages/access`), but nothing in the app wrote either, and owners and admins had no view of every link in the workspace.

## Decision

1. **Owners and admins get a Links screen at `/links`,** beside Members in the sidebar's footer. It lists every link in the workspace, live first, then revoked, newest first: the page (a link to it, or "A page no longer here"), who made it ("a former member" once they have left), when, and when it was last opened. A live link that opens nothing says why, in the order `packages/access` checks: links are off, its maker left or is a guest, its page is gone or in the trash. Live links can be revoked here. Members and guests see a sentence at the address instead; a page's own links stay in its Share dialog.
2. **The switch is a checkbox on that screen,** written on the device as a PATCH of `workspace.links_enabled`, so it works offline and the server checks it. The `workspace` table now tracks metadata for that. The text says what each position does: off stops every link at once; on again brings back those not revoked.
3. **Removing someone, or making them a guest, asks which of their live links to keep.** The confirmation lists their live links, none kept by default, with the sentence that a kept link keeps working with the remover as its maker (the server makes the actor each kept link's creator). The kept ids go in the operation's metadata as `keepLinks`, deduplicated and left out when empty, so the server's operation hash is the same on a retry. A change to guest of someone with no live links happens at once, as before; other role changes never ask.
4. **Only links still theirs and live when the confirmation is accepted are kept.** A link revoked while the dialog was open is left out rather than sent for the server to refuse.
5. **The links are read from the synced rows** while the Links or Members screen is open, and again whenever PowerSync changes them.

## Consequences

- The members screen reads the workspace's links, so an owner removing someone sees the links that will stop working before confirming.
- A kept link whose page the remover can't see still passes to them; the server decides whether that is allowed.
- Revoked links stay listed for good, as the rows do; there is no clearing of the list.
- PR 12 is done: links can be made, opened, listed, switched off and kept.
