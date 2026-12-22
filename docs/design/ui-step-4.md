# UI polish, step 4: sidebar, Settings and page header

**Status:** 4a planned and reviewed, 22 December 2026; the reviewer's 15 findings are in the plan below. Part of [UI polish](ui-polish.md); decision record 0128.

Two pull requests, because they fail in different ways:

| | What | Where |
|---|---|---|
| **4a** | The sidebar, one Settings area and the page header | the web app only |
| **4b** | Renaming a workspace, and "New workspace" with its limit | server, rows and web app |

One person can make two free workspaces (decided 22 December 2026).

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

## 4b

### The limit

- Two free workspaces per person, counted as the workspaces **they made** that are live and on the Free plan now. One that is paid for or comped doesn't count, nor one the operator made, one they joined, or one that is deleted.
- Made, not owned: someone made an owner of another team's workspace loses nothing, and giving a workspace away doesn't earn another.
- When a paid workspace falls back to Free, nothing is taken away; they only can't make another while they have two.
- Making and deleting over and over is stopped by a second limit: five free ones made in 30 days, deleted ones included, since a deleted workspace is kept that long.
- Anyone in a workspace can now make one and invite people to it, so sign-up is by invite but no longer the operator's alone. `NEW_WORKSPACES=off` on the server turns making them off.
- The existing cap on how many workspaces an account is in applies too.

### Server

- **Migration 0048:** `app.workspace.created_by`, the account that made it, null for the operator's (so for every one there is now) and once that account is deleted. It isn't synced.
- **`POST /api/workspaces {id, name, displayName?}`** for a signed-in account that has accepted the terms in force. In one transaction, under the account's lock that joining takes: the limits, the workspace, its maker as owner. Returns the same shape as joining. The app chooses the id and keeps it when it tries again, so an answer that got lost doesn't make a second workspace. An account that never chose a name others see must send one, as joining asks. No plan row: that is Free. Refusals are 409 with words the app shows as they are.
- **Renaming** goes through the upload queue as a change to the workspace's row, like the switch for links: owners and admins, decided in `packages/access`. It travels as a map of new names in the access world, written with the rest. Names are normalized (NFC), with runs of spaces made one, 1 to 200 characters, with something visible in them and no control characters; the same check for both, in `packages/schema`. The question before deleting a workspace compares names the same way, and says the current name when it's refused.
- **`features`** gains `rename`, and `workspaces` unless it's turned off, so an app newer than its server offers neither.
- Stripe keeps the name a customer had when it was made.

### Web app

- **Rename:** in General, for owners and admins: a field with the name, and Save. It works offline, and a refusal shows under "Couldn't save" with the name it was to have. The new name shows everywhere at once, and on everyone's devices as it syncs.
- **New workspace:** in the workspace's menu, for everyone, guests included, and on the "No workspace yet" and "No longer in…" screens. A dialog asks for a name, and says that it starts on the Free plan. It asks for the person's own name too if they never chose one. Made, it opens at once, before the device has its rows, and its pages screen offers the templates once the device has it.
- Offline it says it needs a connection. What was typed stays after any refusal.

### Tests

- **Server:** the limits at one below, at and over; two requests at the same moment; the same request twice; paid, comped, comp ended, deleted, restored, operator-made and joined workspaces; terms not accepted; names blank, too long, invisible; renaming by each role, outsiders, and in a deleted workspace; the account deleted.
- **Web:** each role; offline; refused; a double press; switching and opening while rows haven't arrived; the name changing under an open field; an older server.
- **Browsers:** make a workspace, write a page in it and go back; the third refused; a rename reaching a second person; the limit after deleting one.
