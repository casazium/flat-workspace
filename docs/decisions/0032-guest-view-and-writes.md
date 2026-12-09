# 0032: A guest's view and writes

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/rows/writes.ts` (`held`), `apps/web/src/rows/queries.ts` (`EDITABLE_SQL`, `guest_gone`, `SUBTREE_SQL`), `apps/web/src/workspace/Workspace.tsx`, `apps/web/src/workspace/MoveDialog.tsx` (`editable`), `apps/web/src/workspace/Workspace.guest.test.tsx`, `apps/web/e2e/guest.spec.ts` (M2 PR 11d)

## Context

A guest's device holds no `page` rows. PowerSync's guest stream sends them their own `guest_page` rows instead: one for each page shared with them or under a page shared with them, keyed `user:page`, with the page's title, parent, sort key, trash stamp and the guest's level there ([m2-sync.md](../design/m2-sync.md), "The guest table"). Since PR 8a the server has accepted a guest's write to their own row as the same write to the page, with the same checks. Until now the app showed a guest those pages read-only, and nothing a guest did was written.

## Decision

1. **A page write goes to the row the device holds for the page:** its `page` row if there is one, otherwise the guest's own `guest_page` row. The same `pageWrites` serves both, so the workspace screen doesn't choose. A device holds one person's rows, so a page has one guest row at most. A guest row left over after a guest became a member loses to the page row.
2. **A guest's new page is written as their own row, under the id the server will give it** (`user:newPageId`), with the page id, the parent, an empty title and the next sort key among the guest's rows. The server ignores the person, page and level it carries, and takes them from the session. When the page comes back, the server's row replaces the local one in place.
3. **A guest edits only the pages their own rows mark `edit`.** The server sets that level from the nearest share above each page. On those pages the title is editable, the page shows Move and Move to trash, the sidebar row has a "+", and a trashed page has Restore. On view-only pages none of them appear, and Share never appears for a guest. A guest's sidebar heads their pages "Shared with you". It has no "+ New page" and no Private section, and says so when nothing is shared yet. The trash is open to guests, with view-only pages marked.
4. **A guest's move dialog offers only pages they can edit.** View-only pages show, closed and marked "(view only)", so the tree stays readable. There is no top of the workspace and no Private group, because the server refuses a guest a top-level page and a Private section.
5. **What the device shows follows the guest's rows as they change.** A level raised or lowered, or a role changed to member, changes the controls without a reload. Trashing a guest's page hides the pages under it on the device at once, as for members' pages (decision 0027).
6. **A refused guest change reads as a change to the page** in "Couldn't save", under the page's own title. A refused move shows the server's reason, as in decision 0031.

## Consequences

- Guests can work on what is shared with them offline, as members do on the workspace, and the server stays the only judge of what they may change.
- A guest's new page has no creator on the device until the server sends it back, as for members. Guests have no Private section, so nothing reads the creator for them.
- Sort keys for a guest's new or moved page are computed among the pages the guest can see, so they may tie with keys of pages the guest can't see. Ties are ordered by id everywhere, as before.
- Guests can't delete a page for good. The server keeps that for owners and admins, so the app offers it to no one yet.
