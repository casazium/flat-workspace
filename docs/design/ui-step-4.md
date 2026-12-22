# UI polish, step 4: sidebar, Settings and page header

**Status:** 4a planned and reviewed, 22 December 2026; the reviewer's 15 findings are in the plan below. Part of [UI polish](ui-polish.md); decision record 0128.

Two pull requests, because they fail in different ways:

| | What | Where |
|---|---|---|
| **4a** | The sidebar, one Settings area and the page header | the web app only |
| **4b** | Renaming a workspace, and "New workspace" with its limit | server, rows and web app |

4b waits for one decision: how many workspaces one person can make. The proposal is two free ones.

## 4a

### A menu (`ui/Menu.tsx`)

A button that opens a short list of actions, used by the four menus below. It follows the ARIA menu button pattern:

- Enter, Space or Down opens it on the first item, Up on the last. Up and Down go round, Home and End jump, a letter goes to the next item starting with it.
- Escape and Tab close it. Escape gives the keyboard back to the button and closes nothing else (not the phone's drawer).
- A press outside closes it, and the button gets the keyboard if nothing else took it. So does a shortcut such as Ctrl+K, before search opens, and anything that puts the button out of reach (the drawer closing, a sheet opening).
- The second click of a double-click on an item does nothing, whatever is under the closed menu.
- Choosing an item closes the menu and gives the keyboard back to the button **before** the action runs, so a dialog the action opens returns it there.
- It stays inside the window: it opens upward or leftward where there's no room, and scrolls if it's still too tall.
- An item can be a link (a real `href`, so it opens in a new tab), a choice (`menuitemradio`) or an action. Items can form a named group.
- It is drawn over the phone's drawer, and under sheets, search and, on a phone, the notice of a new version.

### Sidebar, from the top

1. **The workspace's name**, a menu: Settings, Invite people (owners and admins), the account's workspaces when there is more than one (the one in use ticked), Sign out. The button has an arrow, so it looks like one. The person's name stays below it, with the offline note.
2. **Search, Inbox, Chat** as matching rows with icons.
3. **Favorites**, as now.
4. **Pages**, with one "New" menu: New page, New database, From a template. Guests see "Shared with you", without it.
5. **Private**, with a menu of its own: New private page, New private database.
6. **Trash, Install and Settings** at the bottom. The trash list still opens there; its own screen is step 6. Install shows when the browser offers it; an iPhone's install steps stay too, with their "Don't show this again", hidden while This device is open.

"Couldn't save" stays where it is. **The question about unsent changes becomes a dialog:** Sign out is now at the top, and the question was at the end of the list, unseen. It takes the keyboard, and Escape stays signed in. The beta terms' screen keeps its own.

### Settings

One area: a list on the left, the chosen screen on the right. The list stays in place between screens, so the keyboard stays on the link followed. On a phone, "/settings" shows the list and General; the other screens have a link back to it, which takes the keyboard.

One table in the code names every screen, its address and who sees it. The routes, the list and "is a screen open?" all read it: today Billing is missing from the last, so on a phone it opens under the page list, coming back from paying included.

| Name | Address | Who |
|---|---|---|
| General: the workspace's name, your role, **deleting the workspace** (owners; moved from Billing) | `/settings`, new | everyone |
| Members, with Slack | `/members` | owners, admins |
| Billing | `/plan` | owners, admins |
| AI | `/ai` | owners, admins |
| Shared links | `/links` | owners, admins |
| Import, Export | `/import`, `/export` | members and above |
| This device, with where you're signed in, **signing out** and deleting your account | `/device` | everyone |
| Advanced: Connected AI tools | `/tokens` | members and above, always: tokens made earlier can be revoked while AI is off |

Addresses don't change: emails, Stripe, Slack and the OAuth pages link to them. Someone who opens a screen they can't use still gets today's sentence saying who can.

### Page header

One line above the title: where the page is on the left, and on the right the saved state, Comments (phones), the star, **Share**, and a "Page actions" menu with History, Move and Move to trash. The title has its own line at every width. This puts the actions back above the title, where decision 0124 had moved them below in narrow windows; they still never run off the edge.

- **Where the page is:** its part of the sidebar, then each page it's in, as links. Only pages on this device count: a guest's path starts at the first page they can see. With more than three, the middle ones go in a "…" menu. "Private: only you can see this page." stays as it is.
- **The saved state:** Saved, Saving… and Connecting… go in the line. The longer messages, which a person has to act on, take the full width under the title. It's one live region either way, empty for databases, pages not opened yet and old versions. A shared link's page keeps its own.

- What each person sees doesn't change, only where. A menu with nothing in it isn't drawn.
- History's item says "Close history" while it's open. Closing it gives the keyboard back to the menu's button, on a computer too, where it's lost today.
- A database's row shows its database there, instead of the separate line above its text.

### Words to change

The onboarding guide, the privacy notice, the inbox, the restore email, the AI tools' consent page and the AI screen name the old places. "Tokens" becomes "Connected AI tools" everywhere it names the screen. Billing keeps a line saying where deleting the workspace went.

### Not in 4a

Rename and New workspace (4b); the trash's own screen, the comments column and the settings' wording (step 6).

## Tests

- **Menu:** every key above, outside presses, links, choices, an item that's gone while it's open, two menus at once, Ctrl+K, its button put out of reach, a double-click, nothing left listening after it closes.
- **Settings:** the list for owner, admin, member and guest; each address, at a phone's width too; an empty workspace; offline; a role that changes while a screen is open.
- **Sidebar and header:** what each role sees; switching workspace from the menu; signing out with unsent changes; the keyboard after each dialog, History and chat; a path with a missing parent, a loop and 20 levels.
- **Browsers:** the existing specs through helpers for the menus, in all four setups, and one new spec for finding things: from a page to Settings, each screen, and back, by keyboard and by touch.
- The same 29 screens photographed before and after, light, dark and phone.

## 4b, once the limit is decided

- **Rename:** owners and admins, in General; a row change through the upload queue like the links switch, so it works offline; refused when blank or too long.
- **New workspace:** a name, then an empty workspace with its maker as owner on the Free plan. Made on the server only, in one transaction with the count, so two presses can't pass the limit. Also offered on the "No workspace yet" screen.
