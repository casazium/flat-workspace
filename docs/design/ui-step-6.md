# UI polish, step 6: finish

**Status:** built, 22 December 2026 ([decision 0131](../decisions/0131-comments-trash-words-titles.md)). Part of [UI polish](ui-polish.md). One pull request: the web app, and the words of a few server messages the app shows. No migration or dependency.

## What it fixes

From the reviews: a comments column on every page even with none, and a reply form on every thread; the trash opens under the sidebar's links; developer words in settings; an unfinished filter warns that it "isn't working as set". Every browser tab says only "Decklepad".

Found while planning: **Restore fails for a page whose parent is also in the trash.** Trashing a page puts the pages inside it in the trash too, and the list shows them all, each with Restore. The server refuses one before its parent, so the change comes back under "Couldn't save".

## 1. Comments

- **The column shows only when it's wanted.** On a computer it opens by itself when the page is opened and has open threads. This is decided once for each opening: when its threads are first read, or on a new device once the first sync is done, and not if the reader has used the button or is in the text by then. Otherwise the page has the space to itself.
- **A Comments button in the page's header,** as on a phone, opens and closes it, with the number of open threads beside it.
- A thread that arrives while someone reads or types changes the number, and doesn't open the column: the text would move under them. Nor does the column close by itself when its last thread is resolved.
- It also opens for the toolbar's Comment and a notification's thread. **A click on commented words only marks the thread,** as on a phone: that click is as often to edit them, and the lines would wrap anew under it. The button then opens at that thread.
- The column's state is apart from the phone's sheet: a window made narrow doesn't put the sheet over the page. A sheet that is open as a phone is turned becomes the column, so a comment being written stays in sight.
- The button is named "Comments, 3 open", and "Comments" when none is.
- Below 1,000px the column is under the text, so opening it with the button brings it into view.
- **The text narrows as the column opens** in a window under about 1,430px, as there isn't room for both; above that it only moves over. That happens as the page opens or when it's asked for, never by itself later.
- The panel stays mounted while hidden: it draws the highlights, and holds a reply half-written. History still takes its place, as now, and drops such a reply.
- **Reply is a button** that opens the form, with the keyboard in it. Cancel, or Escape, closes it. It closes once sent, and gives the keyboard back to Reply; a reply that couldn't be saved stays.
- An empty panel says how to start: "No comments yet. Select some text, then choose Comment." Someone who can't comment sees only the first sentence.

## 2. The trash

- **Its own screen at `/trash`,** opened by the sidebar's Trash, which becomes a link. On a phone the drawer closes and the screen shows.
- Each line has the page's icon and title, when it went, the page it was in if that is still there, "Private" where it applies, and Restore.
- **A page inside another that is in the trash has no line of its own,** at any depth and whether or not it's marked itself (the device marks only the page trashed, and the server the rest), since it can't come back first. The line of the one it's in says "with 3 pages inside", or rows for a database: those the server moved with it, as those come back with it. Worked out by the query, so a trashed database's rows never leave SQLite.
- One trashed earlier gets its line once its parent is back. While a restore waits for the server, the pages it will bring back have no lines.
- After Restore the screen says so, with a link to the page, and the keyboard moves to the next Restore, or to the heading.
- Guests see the pages shared with them, with Restore where they can edit. A guest's device can't know that a page's parent, not shared with them, is in the trash: that refusal gets its own words, for them and for anyone whose device was behind.

## 3. Tab titles

- A page's title first, then the app: "Launch plan · Decklepad". Settings screens, the inbox, the trash, sign-in, an invite, pricing, terms and privacy say their names.
- An unnamed page is "Untitled". A rename shows at once.
- **Nothing of a page is left in the tab's title after signing out,** or where the page isn't open to the reader. A read-only link that is turned off while open loses its page's title too.
- **A Private page is "Private page" in the title.** The browser keeps titles in its history, where signing out can't delete them. Other pages' titles stay there, as any site's do.

## 4. Words

| Now | Then |
|---|---|
| MCP for Studio | Let members connect their own AI tools |
| token | access key |
| Your own endpoint (OpenAI-compatible) | Another AI service (OpenAI-compatible) |
| Endpoint address | The service's address |
| not set up on this server | not available here |
| This server can't keep a key: … AI_KEY_KEY | Keys can't be saved here: whoever runs this server hasn't set that up |
| What agents did | What AI tools did |
| A filter isn't working as set (while it has no value) | nothing: the filter's own panel says it needs a value. The other reasons still warn |

- The consent screen says the same. So do the server messages those screens show: making a key, connecting an app, and checking an AI service. What the server answers to AI tools themselves keeps "token", the right word there.
- "MCP" is said once on each of the two screens, since a tool's own instructions use the word. The instructions for a tool that needs a header keep "Authorization: Bearer", which has to be typed exactly.
- Revoke, managed AI and the API's own fields stay as they are.
- The setting's name in `docs/partners/onboarding.md` and the demos follows.

## Not in this step

Deleting for good from the trash (it can't be undone, and needs its own thought); unread counts in the tab title; remembering a closed column.

## Tests

Unit tests in the three suites for each part; a browser spec, `finish.spec.ts`, in all four browsers: the column is absent, opens, counts and closes; a nested page comes back with its parent and nothing is refused; titles follow the page and clear on signing out. Each fault above is tested by breaking the code.
