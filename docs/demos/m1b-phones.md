# M1b demo: the workspace on a phone

The last part of M1b: the workspace at a phone's size ([decision 0076](../decisions/0076-phones.md)). You play **Ada** (member). Use a phone on the same network, or a desktop browser's device mode at 375 × 812 with touch on (in Chrome's developer tools, the device toolbar; in Safari, Responsive Design Mode).

## Set up

As in the [M2 demo](m2-sync.md#set-up). Ada's workspace has a page **Plan** with a line of text, and a database with a few rows and four or five properties ([the M3 demo](m3-databases.md) makes one).

## Script

1. **The start is the page list.** Open the workspace: the list of pages fills most of the screen, with the page dimmed behind it.
2. **A page fills the screen.** Tap **Plan**: the list slides away and the page has the whole width. The title takes its own line, and the buttons under it are big enough to tap.
3. **The drawer.** Tap **☰ Pages** at the top: the list comes back over the page. Tap the dimmed page beside it to close it; open it again and press Escape on a keyboard, or tap **×**.
4. **Comments.** Select a few words of the line, then tap **Comments**: the comments fill the screen. Tap **Comment**, write something, and send it. Tap **Close**: the words are highlighted in the page. Tap them: the page stays, to edit them, and the thread is chosen. Tap **Comments**: they open at that thread. The **☰ Pages** button shows a dot when the closed list holds something unread or something that couldn't be saved.
5. **History.** Tap **⋯** over the title, then **History**: the versions fill the screen. Choose one: it shows in the page's place, with **← All versions** above it. Tap **Close** in the versions to leave history.
6. **Share, Move, Search.** Each fills the screen, and closes with **Done**, **Cancel** or Escape.
7. **A wide table.** Open the database: the table scrolls sideways inside itself, the row names staying put, and the page itself never moves sideways.
8. **The "/" list.** On a real phone, start a new line near the bottom of a page and type "/": the list opens above the line, not under the keyboard.
9. **Turn the phone.** In landscape on a phone wider than 720 px, or with the window widened, the page list is beside the page again, and the comments beside the text.

## What to check

- Nothing on any screen scrolls the page sideways. In the developer tools' console, `document.documentElement.scrollWidth - document.documentElement.clientWidth` is 0 on every screen above.
- With the drawer closed, Tab never lands in the page list.
- The same steps pass in `apps/web/e2e/phone.spec.ts`, and every other end-to-end test runs at this size too: `pnpm --filter @workspace/web e2e:phone`.
