# 0076: The workspace on a phone

- Status: accepted
- Date: 2026-12-13
- Evidence: `apps/web/src/workspace/narrow.ts`, `Workspace.tsx` (the drawer, and the sheets in `PageView`), `menuPlace.ts`, `SlashMenu.tsx`, `MentionMenu.tsx`, `LinkOffer.tsx`; `apps/web/src/styles.css` (the last section); `apps/web/playwright.config.ts` (the `-phone` projects), `apps/web/e2e/helpers.ts` (`openSidebar`, `closeSidebar`, `openComments`, `closeComments`, `phone`); `apps/web/src/database/grid.ts` (`PHONE_TITLE_WIDTH`), `apps/web/e2e/phone.spec.ts`; `.github/workflows/ci.yml` (`e2e-phone`)
- Plan: [M1b](../design/m1b-workspace.md), PR 5 of 5 ("Phones", question 7)

## Context

The plan asks that below 720 px the page list becomes a drawer opened by a button and the page fills the screen; search, the inbox, comments, history and dialogs open as full-height sheets; table views scroll sideways inside themselves and never the page; buttons are at least 44 px; the editor's menus stay above the on-screen keyboard; and every end-to-end test that opens the sidebar also runs at 375 px in both engines, or the PR says why not. Before this, below 720 px the sidebar sat above the page, so a phone showed the whole page list before any text.

## Decision: one width, told to the components

- **720 px, in one place for each side.** The stylesheet's `@media (max-width: 720px)` lays the phone out; `useNarrow()` (`narrow.ts`) watches the same query with `matchMedia`, so the components know when the list is a drawer and a panel is a sheet. Where there's no `matchMedia` (tests without a layout) it's a desktop. It follows the window: a phone turned to landscape past 720 px gets the desktop layout, and back.
- **No separate phone components.** The same sidebar becomes the drawer and the same panels become sheets, so nothing is written twice and a comment being written survives the phone being turned: the comments' wrapper is the same element at both widths (`display: contents` beside the page, a fixed sheet on a phone).

## Decision: the drawer

- **Open where nothing else is shown, closed on a page.** On a phone the start of the workspace is the page list; anywhere else, the page. Every move to another place hands the drawer back to that rule, and opening or closing it by hand lasts until the next move. A link tapped in the drawer closes it even when nothing moves (the page already open). Until the device's first sync it stays closed: opened before, it would close again under the reader's finger when an empty workspace's templates take the page's place. It isn't opened over an empty workspace's templates, over search or over the template picker, which take the page's place.
- **Closed, it's inert and off the screen**, not hidden: `inert` takes it out of the keyboard's and screen readers' reach, and `transform` out of sight. Open, the page behind it is `inert` and a scrim closes it on a tap; Escape and a close button do too. Opened by its button, it takes the keyboard; closed by hand, it gives it back to the button.
- **What's shown with the page follows the reader.** The "new version" notice is outside the page, so an open drawer doesn't take it out of reach; an error is shown in the drawer while it's open and on the page once it's closed.
- **The `Pages` button is in a bar at the top of the page,** which stays as the page scrolls. What waits in the closed drawer is said on it: a dot, and in its name "1 unread" or "couldn't save".
- **The keyboard is never left nowhere.** Whatever closes the drawer while the keyboard is in it (a link followed, search or the picker opened from it, the window narrowed) gives the keyboard to the drawer's button once the change is drawn. A drawer opened by hand closes when the window changes width.

## Decision: sheets

- **Comments** are a full-height sheet from a **Comments** button in the page's header. The panel stays mounted when the sheet is closed, since it draws its threads in the page. Arriving at a thread from a notification opens the sheet at it. Tapping highlighted text in the page doesn't: that tap is as often to edit the words, which the sheet would cover. It chooses the thread, and **Comments** then opens at it, scrolled into view. The button doesn't take the selection from the page, so the sheet's **Comment** starts a thread on the text chosen before it. Escape in a comment box that holds text drops the text and leaves the sheet open.
- **History** is a sheet of versions. Choosing one closes the sheet and shows that version in the page's place, with **← All versions** above it to choose again. History's own **Close** leaves it.
- **A sheet is modal.** While one is up, the page's header, text and the bar with **Pages** are `inert`, so Tab and a screen reader stay in the sheet. Closing it gives the keyboard back to the button that opened it, or to **← All versions** when a version is shown.
- **Dialogs** (share, move, the template picker, a table's property and formula panels) and **search** are fixed over the whole screen by the stylesheet, search's results with 44 px rows; each already had its own way to close. While share or move is drawn, the page behind it, a database's table included, is `inert`, as behind a sheet; a Move that can't read the pages inside its page draws no dialog and leaves the page in reach. Who a comment's mention doesn't tell is said inside the comment sheet, where the comment was written.
- **The "new version" notice** is over everything; while it shows, the drawer, sheets, dialogs and page leave room at their end to scroll past it.
- **The inbox, members, links, import and "This device"** are screens of their own in the page's place, which on a phone is the whole screen; they need no sheet.

## Decision: touch, tables, menus

- **44 px at least** for what a finger touches in the drawer, the page's header, the sheets and dialogs, the inbox, view tabs and the editor's lists. Buttons that appear only on hover (a page's `+`, a row's Open) are always shown. These rules hold below 720 px and on any touch screen (`pointer: coarse`), so a phone turned to landscape past 720 px keeps them with the desktop's layout.
- **Tables already scrolled inside themselves** (`.database .grid { overflow: auto }`). On a phone the column of row names is 150 px, not 280, so a column of cells fits beside it. The page's column can't grow past the window (`min-width: 0`), and an import's table of columns scrolls inside itself too. The page's header now wraps, the title taking its own line, so a page's buttons never push it sideways, and the editor leaves room on the left for the blocks' drag handles. A test checks that a table wider than the phone scrolls and the page doesn't.
- **The editor's lists stay above the keyboard.** A phone's keyboard covers the window's end without making it shorter, so `menuPlace` counts only what `visualViewport` says can be seen as room, measured against the layout viewport (`clientHeight`, which `position: fixed` uses, not `innerHeight`, which iOS can shrink), and draws the list again when the keyboard comes or goes. It also moves a list in from the right edge of a window too narrow for it, at any width: the one change a desktop can see, and only for a caret within 328 px of the window's right edge. Playwright can't open an on-screen keyboard, so this is tested with a stand-in viewport (`menuPlace.test.ts`), and on a real iPhone by hand.

## Decision: the whole suite at 375 px

- **Two more Playwright projects,** `chromium-phone` and `webkit-phone`: 375 × 812, by touch, `isMobile`. They run every spec, not a chosen few, as their own CI job (`e2e-phone`) beside the desktop's, so CI takes no longer. `pnpm --filter @workspace/web e2e` runs the desktop's two projects and `e2e:phone` the phone's. (Since [decision 0127](0127-a-ci-job-for-each-browser.md) each project has a CI job of its own, and `e2e-phone` is a check that all of them passed.)
- **Specs open the drawer to use it.** `openSidebar(page)` opens it on a phone when it's closed and returns the list, closing first a sheet or a Share dialog left open over it, as a person would; following a link or making a page closes it again, as it does for a person. Specs that only look at the list don't open it: closed, it's still there. In the same way `openComments` and `closeComments` open and close the comment sheet on a phone; text assertions read the panel whether or not it's shown. `phone.spec.ts` holds what only a phone has, and runs only there.
- **Which tests don't run at 375 px, and why,** is in [the acceptance list](../design/m1b-acceptance.md#phones).

## Consequences

- A component that shows something over the page on a phone must close the drawer first, as search and the template picker do, or the page it's in is inert.
- New end-to-end steps that use the sidebar go through `openSidebar`; one that doesn't fails in the `-phone` projects, which is how it's caught.
- The iPhone checks by hand ([the list](../demos/m1b-app-and-favorites.md#on-a-real-iphone)) gain the keyboard and the drawer.
