# 0124: Everyday steps that seemed broken

- Status: accepted
- Date: 2026-12-21
- Plan: [UI polish](../design/ui-polish.md), step 1

## Context

Three reviews of the whole app found steps that seemed to do nothing, or did the wrong thing. Share and Move opened below the page. A new page left the keyboard on the button, so typing its name made more pages. Trashing said nothing. The workspace opened on an empty screen. Some of what a page or database holds was stored and never drawn.

## Decision

- **Share, Move and the template picker are dialogs** over the middle of the window (`Dialog.tsx`), and still sheets over the whole screen on a phone. A dialog takes the keyboard, keeps it, and gives it back. Escape or a press beside it closes it, except while a template is being copied. A press beside it doesn't while a link just made is still uncopied: its address is shown only once.
  - **Not the browser's `<dialog>`:** that is drawn over everything, and on a phone the notice of a new version has to stay above a dialog.
- **A new page or database gives its title the keyboard**, once. Enter in a title goes on to the text. A new page's text opens only once the server has the page, so until then a plain field takes what is typed and puts it in the page as it opens. Its words are kept while the app is open, not on the device: closing the app asks first, and offline the field isn't offered.
- **The workspace opens on a page:** the one opened last on this device, or else the first in the list. A phone still opens on its page list. The page takes the bare address's place in the history, so Back doesn't stop there.
- **Trashing a page or row says so, with Undo, for 10 seconds.** The notice waits while the pointer or the keyboard is on it. The trash still has the page afterwards. Trashing an open row goes to its database. A page brought back opens its text once the server has the restore, as a new page does: opened sooner, the server refuses it and the device drops its copy. A second press on Move to trash within 0.7 seconds does nothing, or a double-click would also take the page that opens next.
- **An option shows its colour:** the stored one, where it's a name we know, or one by its place among the options. Nothing is stored yet, so removing an option can change the colour of those after it. Choosing colours comes in step 5 and will store them.
- **Also drawn now:** a callout's icon, the tick in a database's box, and a readable background for your own chat messages in dark mode.
- **A page's actions go under its title** in a narrow window. (Now over it, at every width: [0128](0128-one-sidebar-one-settings.md).)

## Consequences

- Anything new that opens over the page uses `Dialog`.
- `light-dark()` needs a browser from 2024 (Safari 17.5, Chrome 123, Firefox 120). In an older one, options keep the single green they had.
