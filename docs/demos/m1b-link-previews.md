# M1b demo: link previews

The third part of M1b: link cards that show the linked page's title. You play **Ada** (member) and **Gus** (guest).

## Set up

As in the [M2 demo](m2-sync.md#set-up), on a server that can reach the internet (staging, or your machine with a connection). Make a page and share it with Gus, view only. `LINK_PREVIEWS` is on unless the server sets it to `off`.

## Script

1. **From the menu.** In a page, type `/card`, press Enter, paste a web address, say an article on a news site, and choose **Add link card**. The card shows at once with the site's name and the address. A moment later the site's name becomes the article's title.
2. **Undo.** Press Ctrl+Z (Cmd+Z on a Mac) once. The whole card goes: the title was never a step of its own.
3. **Pasting.** In an empty line, paste an address. It's a link, as always, and **Show as card** appears beside it. Choose it: the line becomes a card, and its title comes in. Paste another and press any key instead: the offer goes, and the link stays a link.
4. **No title.** Make a card for `https://title.invalid/`. After about 5 seconds the card still shows its address, with **Get title** in its corner. Press it: "Getting title…", then "No title found. Try again".
5. **Offline.** Turn the network off and make a card. It keeps its address. Turn the network on and press **Get title**: the title comes in.
6. **Gus.** As Gus, open the shared page. He sees the titles Ada's cards got, and no **Get title** on the one without.
7. **Inside your network.** Make a card for `http://localhost:4323/` or `http://192.168.1.1/`. No title comes, after the same 5 seconds as any failure. Nothing on your network was asked.
8. **The limit.** After 30 requests in an hour, counting the cards made in the steps before, the next **Get title** finds nothing at once; the card keeps its address.

## What to check

- `SELECT count(*) FROM app.link_preview_request WHERE at > now() - interval '1 hour'` counts the requests in the last hour, Ada's and everyone's.
- The server's log has an info line per fetch that found no title, with only its reason (`no address`, `timed out`, `status 404`, `too many at once`…), never the address. Refusals for access or the limit aren't logged there.
- With `LINK_PREVIEWS=off` and a restart, step 1 keeps the address and step 4's button finds nothing.
