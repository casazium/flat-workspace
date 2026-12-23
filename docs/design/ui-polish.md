# UI polish: review and plan

**Status:** agreed, 21 December 2026. Step 1 is built ([decision 0124](../decisions/0124-everyday-steps-that-seemed-broken.md)), step 2 ([decision 0125](../decisions/0125-writing-formatting-links-empty-page.md)), step 3 ([decision 0126](../decisions/0126-visual-foundation.md)), step 4 ([0128](../decisions/0128-one-sidebar-one-settings.md) and [0129](../decisions/0129-people-make-workspaces.md)), step 5 ([0130](../decisions/0130-tables-edited-by-clicking.md)) and step 6 ([0131](../decisions/0131-comments-trash-words-titles.md)).

Three reviews of the whole app were done separately: two by independent AI reviewers (Opus and Fable) and one by the session that built much of it. None saw another's findings until all three were written. They used the running app with a made-up studio's workspace, on a computer and at phone size, in light and dark.

**What this review can't tell us:** where real people get stuck. No real phone, Safari, screen reader, slow connection, board drag or full import was tested. The first team will show the rest.

## Verdict

All three agree. The structure is sound and this is not a redesign. The app looks rough because it never got shared design decisions: raw browser buttons sit beside styled parts, every action is a grey word of equal weight, and "dialogs" are boxes dropped into the page. A few things are broken rather than rough, and those come first.

## Leave alone

- the page reading view, search, the slash menu and the templates
- the green, the ink colours and the system font
- the plain, honest wording
- the phone drawer and 44px targets
- the table's density

No component library, web font, illustrations or animation.

## Broken (reproduced in the running app)

"Found by" counts the three reviews.

| # | What happens | Found by |
|---|---|---|
| 1 | Share and Move open below the page: 1,408px down in a 900px window on a long page. They seem to do nothing. | 3 |
| 2 | After "+ New page" the cursor stays on the button. Typing "Review notes" and Enter made three pages and kept none of the text. | 2 |
| 3 | No visible formatting: selecting text offers only "Ask AI" and "Comment". There is no control to link the selected words. | 2 |
| 4 | Your own chat message is unreadable in dark mode (1.1:1). | 2 |
| 5 | Moving a page to the trash gives no message and no Undo. | 2 |
| 6 | Option colours are stored but never drawn: "To do" and "Done" are the same green. | 2 |
| 7 | A callout's icon is stored but never drawn. | 1 |
| 8 | A ticked box in a database is a solid square with no tick (from the stylesheet). | 1 |
| 9 | One click, or two separate clicks, don't edit a table cell; only a double-click does. | 1 |
| 10 | At 800px wide, the page's actions run off the right edge. | 1 |

## Confusing

- **Sidebar:** three grey buttons, then ten equal links at the bottom. Settings can't be found; the owner had to ask how to create and delete a workspace. (3)
- **No way in the app to create or rename a workspace.** Deleting one is under Billing. (1, and the owner)
- **Page header:** History, Move, Share and Move to trash look the same and sit side by side. (3)
- **The app opens on "Pick a page, or create a new one."** in an empty window. (3)
- **The property menu opens at the top right**, away from the column clicked. (2)
- **Board cards show bare numbers and an unlabelled box.** (3)
- **Comments:** a column on every page even with none, and a reply form on every thread. (3)
- **Developer words in settings:** MCP, tokens, endpoint, "not set up on this server". (3)
- **The trash list opens under the sidebar's links.** (2)
- **An unfinished filter warns that it "isn't working as set".** (1, not reproduced a second time)

## Unfinished

- 13 text sizes and 10 corner sizes; settings screens with titles from 14 to 32px (3)
- input borders at 1.35:1, too faint (2)
- browser-blue links, 1.9:1 on dark (3)
- the phone's unread dot covers the "P" of "Pages" (3)
- an empty page with no hint and a stray drag handle (3)
- a sign-in page that never says Decklepad (2)

## The visual foundation

- **Text:** 12, 14, 16, then 18 (sections), 24 (settings titles) and 32 (page titles; 26 on phones).
- **Spacing:** 4, 8, 12, 16, 24, 32, 48. **Corners:** 6 controls, 8 cards and menus, 12 dialogs.
- **Buttons:** 32px high (44 on touch). One filled green main button per screen or dialog; outlined; quiet; danger, filled only in the last confirmation.
- **Focus:** a 2px green ring everywhere.
- **New colours**, beside the present ones:

| Use | Light | Dark |
|---|---|---|
| surface (sidebar, cards) | `#f6f7f8` | `#1b2026` |
| hover, selected | `#eceff2` | `#272e37` |
| control border (at least 3:1) | `#838d9a` | `#6f7a88` |
| caution | `#8a4f00` | `#e8b45a` |

- **Option colours:** grey, green, blue, amber, rose and violet, each readable in light and dark.
- **Icons:** one small set drawn as inline SVG, replacing typed symbols. Copying from an existing set needs a licence check and a decision record.

**Sidebar:** workspace name with a menu (settings, invite, switch, new workspace, sign out); Search, Inbox and Chat as matching rows; Pages with one "+ New" menu; Private; Trash and Settings at the bottom.

**Settings:** one area with its own list: General (name, delete), Members, Billing, AI, Shared links, Import, Export, This device, and Connected AI tools under Advanced. Present addresses keep working.

**Page header:** where the page is on the left; saved state, comments, star, **Share** and a "⋯" menu (History, Move, Move to trash) on the right.

## Where the reviews differed

- **Formatting buttons:** Fable wants them before any team; Opus puts them fourth, still before the team. Here they are second, because a non-technical team will look for them on the first day.
- **Databases:** both reviewers leave these until after the first team. Here option colours and the tick move into step 1, because they are faults and small. If the first team lives in task lists, step 5 comes before they start.
- **Tokens and MCP:** "Advanced" for both. Import and Export stay easy to find: being able to leave is a promise.

## Order

Each step is one pull request with tests, and the same set of screenshots is taken again after it.

| Step | What | Size | Before the first team? |
|---|---|---|---|
| 1 | **Fix what's broken:** 1, 2, 4 to 8 and 10; open on the last page; the phone's dot | Medium | Yes |
| 2 | **Writing:** formatting buttons, links, the hint on an empty page | Medium | Yes |
| 3 | **Foundation:** colours, text sizes, buttons, inputs, icons, sign-in, on every screen | Medium | Yes |
| 4 | **Sidebar, Settings and page header,** with rename and "New workspace" | Large, maybe two | Yes |
| 5 | **Databases:** editing on click (9), property menu, board cards, choosing option colours | Large | If they live in task lists |
| 6 | **Finish:** comments, trash screen, wording, tab titles | Medium | No |

Step 4 is two pull requests ([its plan](ui-step-4.md)): 4a, the sidebar, Settings and the page header ([decision 0128](../decisions/0128-one-sidebar-one-settings.md)); 4b, rename and "New workspace".

**Decided for 4b:** one person can make two free workspaces (22 December 2026).
