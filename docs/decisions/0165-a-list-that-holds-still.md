# 0165: The page list holds still while it's pressed

- Status: accepted
- Date: 2026-12-26
- Evidence: `apps/web/src/ui/still.ts`, `apps/web/src/ui/Menu.tsx`, `apps/web/src/workspace/Workspace.tsx`, their tests, and `apps/web/e2e/steady.spec.ts`
- Changes: [0128](0128-one-sidebar-one-settings.md), what an open menu shows

## Context

A click on **New** just after a workspace opened was sometimes lost. The list was drawn before the app knew whether there is a Chat row, which the server says a moment later, and which favorites there are. Both stand over "New" and the pages, so these moved down as people pressed them: the press landed on the button, its release beside it, and the browser made no click for either. Browser tests failed at random this way, about once in 100 openings on a busy machine.

A menu had the same fault. On a page just made, "History" joins the Page actions menu once the server knows the page, and pushes the other items down: a press meant for "Move to trash" could land on "Move".

## Decision

1. **As a workspace opens**, what stands under the Inbox is drawn once its rows are read and the server has said whether there is a Chat row. It waits 500 ms at most, so a slow server doesn't hold up the pages. Offline, the question fails at once and nothing waits. A workspace switched to waits for its own answers, one come back to as well.
2. **Afterwards**, the list, its favorites, the Chat row and the pages stay as they are while something in it is pressed, until the click has been answered (`apps/web/src/ui/still.ts`).
3. **An open menu** keeps its items where they are while a pointer is on it. One that arrives waits until the pointer has gone, or for the next time. Before a pointer reaches it, an arrival shows at once: someone who opens the menu early would otherwise not find their other workspaces in it. One that goes, goes at once, as it can no longer be done. A new name where another has gone is taken for that item renamed.
4. **The page that opens in place of one moved to the trash** is chosen as the screen is drawn, not a moment after. On a slow device a click could come in between: Trash opened, and that page then opened over it (added 2026-12-26, after a browser test failed this way in CI).
5. **The members screen** holds its list, and the links named in a removal's question, the same way: someone joining moves every button under the list, and a press on "Make an invite link" was lost so in CI. A press on a menu of the browser's own, such as a role's, holds nothing, on this screen or any other: the menu opens at the press, and the release may never be told (added 2026-12-30).

Not chosen: opening a menu as it's pressed, which would mend "New" and leave the rest of the list; a Chat row kept empty until the server answers, which moves everything for those without AI; and longer waits in the tests, which would hide it.

## Consequences

- The pages can appear up to half a second later than before when the server is slow. Normally the two answers come together.
- An answer that takes longer than that still moves the list, but never during a press.
- On a device that has never synced the workspace, favorites arrive with the first sync and move the list then, again not during a press.
- Going to another page or workspace closes what was open over the last one: a phone's page list, the dialogs, the template picker, search and "New workspace". They close as the new place is drawn, not a moment after, when that would undo a press made in between, such as a tap on "Pages" (added 2026-12-26). A cell open in a table closes the same way when its row goes. `Workspace.early.test.tsx` and `DatabaseTable.test.tsx` press at that moment.
