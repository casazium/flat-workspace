# M1b demo: favorites and the installed app

The first part of M1b: the pages someone uses most are at hand on all their devices, and the workspace is an app. You play **Ada** (member) on a computer and on a phone.

## Set up

As in the [M2 demo](m2-sync.md#set-up). Installing, offline use and new versions need a built app served over https, so show those on staging.

## Script

1. **Favorites.** As Ada, open three pages and choose the star beside each title. They appear under **Favorites** at the top of the sidebar, in the order starred. Choose **Edit**, and move one up with the arrow, by mouse or keyboard. Open the workspace on the phone: the same favorites, in the same order. Nobody else sees them.
2. **Losing a page.** Stop sharing a page with a guest who starred it. It leaves their Favorites at once. Trash one of Ada's: it's hidden, and restoring it brings it back to its place.
3. **Install.** In Chrome or Edge, choose **Install** at the bottom of the sidebar. The app opens in a window of its own with its icon.
4. **This device.** Choose **This device** at the bottom of the sidebar: how much is kept, whether the browser will keep it, and what waits to be sent. Turn the network off, rename a page, and it's listed. Turn it on, and the list empties.
5. **A new version.** Leave the app open and deploy a change. Within an hour, or when the app next comes to the front, it says **A new version is ready**. Go on writing: the notice stays in the corner and nothing moves. Choose **Reload**.

## On a real iPhone

These can't be tested by machine. The first run, on 18 December 2026, is in [M7's acceptance list](../design/m7-acceptance.md#the-ios-install-test).

- [x] In Safari, the note on adding to the Home Screen shows once, and not after it's dismissed.
- [ ] Share, then Add to Home Screen: the name and icon are right, light and dark.
- [x] The app opens without Safari's bars. It may already be signed in: iOS can carry Safari's sign-in over. Otherwise signing in by code works, and by Google if it's set up.
- [ ] With airplane mode on, it opens, shows pages, and keeps what is typed. That arrives once the connection is back.
- [x] **This device** says whether iOS will keep the storage.
- [ ] On a phone ([the phone demo](m1b-phones.md)): the page list is a drawer; comments and history fill the screen; typing "/" near the bottom of a page opens the list above the keyboard, not under it; nothing scrolls sideways.
- [ ] **The 8-day test:** write something offline, close the app, and leave the phone alone with it for 8 days. The text and pages are still there. Do this once from the Home Screen and once from Safari alone, where iOS is expected to clear it.
