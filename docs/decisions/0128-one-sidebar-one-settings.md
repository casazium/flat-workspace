# 0128: One sidebar menu, one Settings, one line over a page

- Status: accepted
- Date: 2026-12-22
- Plan: [UI polish](../design/ui-polish.md), step 4; [its details](../design/ui-step-4.md)
- Changes: the last point of [0124](0124-everyday-steps-that-seemed-broken.md) (where a page's actions go), and where the screens of [0079](0079-ai-settings-metering-endpoints.md), [0083](0083-api-tokens.md) and the plan are opened from

## Context

The sidebar ended in up to nine links, in no order, under however many pages there were: Trash, Members, AI, Tokens, Links, Billing, Import, Export and This device, then Sign out. Which ones showed depended on role and on what was switched on. A page had up to seven buttons around its title, and nothing said which page it was in. On a phone, Billing opened under the page list, because each screen had to be named in two places and it was missing from one.

## Decision

- **One menu, ours** (`ui/Menu.tsx`): a button whose items work with the arrows, letters, Home, End, Escape and Tab. It closes before its choice runs, with the keyboard back on its button, so a dialog the choice opens has somewhere to give the keyboard back to. The second click of a double-click on an item does nothing. No dependency: it's about 270 lines, and the libraries that do this bring a system for everything else too.
- **The workspace's name opens its menu:** Settings, Invite people (owners and admins), the account's workspaces when there is more than one, Sign out.
- **The question about unsent changes is a dialog.** It was at the end of the list, and its button is now at the top.
- **Pages and Private each have one menu for new things,** instead of five buttons.
- **Settings is one area with a list of its screens.** One table (`workspace/settings.ts`) gives each screen's address, name and who sees it. The routes, the list and "is a screen open?" all read it. Addresses are as they were, since emails, Stripe, Slack and the consent page link to them; `/settings` is new.
- **Deleting the workspace is under General,** not at the end of Billing. Billing says where it went.
- **"Tokens" is called "Connected AI tools",** and is always listed for members. It was hidden while AI and MCP were off, which also hid tokens a person might want to revoke.
- **One line over a page's title:** where the page is, how it's saved, Comments on a phone, the star, Share, and a menu with History, Move and Move to trash. The title has its own line at every width. A state the reader has to act on ("You're offline…") takes the page's width under the title instead. It's one live region either way, so it's read out once.
- **A row's database is in that line** like any page above it, in place of "← Tasks".
- **A workspace this device has never held is asked about.** The app said "No longer in…" of one just joined, since a sync can end before the new membership reaches the sync service. Now the server is asked whether the person is in it; when it can't be reached, what the device has stands, as before.

## Options considered

- **A Settings dialog over the page.** Its screens have addresses that are linked to from outside, and some are long.
- **Keeping Import and Export in the sidebar.** Being able to leave is a promise, so they stay entries of their own in the list, two clicks away and named in the onboarding guide.
- **The browser's own `popover`.** It needs Safari 17 and Firefox 125, and the focus and arrow keys would still be ours to write.

## Consequences

- A new screen about the workspace or the account is a line in `settings.ts` and a case in `Workspace.tsx`.
- Move to trash, Move and History take one press more. Making a page takes one more too.
- Tests press these through helpers (`src/ui/testing.ts`, `e2e/helpers.ts`), so the next move changes two files instead of sixty.
- Renaming a workspace and making one come next (step 4b), and go in General and in the workspace's menu.
