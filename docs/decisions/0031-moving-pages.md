# 0031: Moving pages

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/workspace/MoveDialog.tsx`, `apps/web/src/rows/writes.ts` (`move`), `apps/web/src/rows/queries.ts` (`placed`, `SUBTREE_SQL`), `apps/web/src/workspace/Workspace.move.test.tsx`, `apps/web/e2e/move.spec.ts` (M2 PR 11c)

## Context

The server has taken moves through `POST /api/sync/upload` since PR 8a: a PATCH of a page's `parent_id`, `sort_key` and `scope` becomes `movePage`. `packages/access` refuses a move under the page itself or a page inside it, and a move into a trashed page or a page in the other section. It refuses a move into Private unless the mover made the page and every page under it, and nothing in it is shared or linked ([m2-sync.md](../design/m2-sync.md), decision 9; [research](../research/m2-links-and-private-moves.md)). A move between sections rewrites the scope of the whole subtree on the server. Until now nobody could move a page from the app.

## Decision

1. **Members and above get a Move button on every page they can edit,** workspace and Private alike. Guests have none until PR 11d.
2. **The dialog lists every place the page can go.** That is the top of the workspace, the top of Private, and every page in either section except the page itself and the pages under it. The page's current place is shown but can't be chosen. A moved page goes last among its new siblings.
3. **Private is closed in the dialog, with the reason, only where the server would refuse anyway:** when a page in the subtree was made by someone else. A page this device made that the server hasn't sent back yet counts as the reader's. Shares don't close Private. The dialog says how many there are, and the button becomes "Stop sharing and move".
4. **Moving into Private stops the subtree's shares in the same transaction,** before the move. PowerSync uploads a transaction in order, so the server sees the DELETEs first and the move then passes its check. Links join this step in PR 12.
5. **On the device a page takes its section from the top of its tree.** A move writes only the moved page; the server's rewrite of the pages under it arrives later. So the sidebar, `create` and `move` follow the top page, and the pages under a moved page go with it at once, offline too. On the server a tree is always one section, so this matches what arrives. A page in a loop of parents, which a device can hold mid-sync, keeps its own section.
6. **A refused move shows the server's own reason** in "Couldn't save", e.g. "Only pages you made, with nothing under them made by others, move into your Private section." A move can be refused for many reasons, and the server's words name the right one. Other refusals keep the app's own words.
7. **PowerSync sends only the columns a move changes.** A PATCH carries `scope` only when the section changes, and an unchanged parent or sort key isn't sent. The server keeps its own value for anything not sent.

## Consequences

- Pages can be reorganised, and drafted in Private then published to the workspace, from the app.
- Moving a page under itself is refused on the device before anything is queued, so a device never holds a loop it made.
- If the server has already moved a page elsewhere and the device doesn't know yet, a move that leaves the parent unchanged on the device doesn't send it. The server's parent stands, and an impossible result is refused with its reason.
- There is no drag and drop yet, and no reordering among siblings; both can come with the sidebar's later work.
