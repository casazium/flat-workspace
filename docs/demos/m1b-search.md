# M1b demo: search

The second part of M1b: finding a page by any word on it. You play **Ada** (member) and **Gus** (guest).

## Set up

As in the [M2 demo](m2-sync.md#set-up). Make a few pages with text in them, a database with a row or two, and share one page with Gus. The index is a few seconds behind the pages, and an upgraded database catches up in the background after the deploy (about 4 minutes for 10,000 pages).

## Script

1. **Open it.** Press **Ctrl+K** (Windows, Linux) or **Cmd+K** (Mac), from anywhere, inside a page too, or choose **Search** at the top of the sidebar. Before anything is typed it lists the pages opened last on this device.
2. **Titles at once.** Type the start of a title, say `pla`. **Titles** fills before you stop typing, with the match marked. A row is listed with its database: "Acme in Vendors".
3. **Words on pages.** Type two words from different places, one from a page's title and one from its text, say `plan budget`. A moment later **In pages** lists the page with the text around the match. Pages already under Titles aren't listed again, and Titles don't move. Choose the result: the page opens at that block.
4. **Any language.** On a page, write `東京都の会議メモ` and `Ångström café`. Search `会議` and `angstrom cafe`: both are found.
5. **What a guest finds.** As Gus, search a word that is on the shared page and on one that isn't. Only the shared one is listed, and nothing says anything was left out.
6. **Offline.** Turn the network off and search again. Titles still answer, and it says only titles were searched.
7. **On a phone.** The dialog fills the screen; choose a result with a tap.
