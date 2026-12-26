# M1b plan: search, favorites, link previews, templates and the installed app

Status: **approved 2026-12-12 with the recommended answers** (questions at the end). Reviewed independently on 2026-12-12 and changed for it; what changed is under "The review". Milestone M1b of [the week-2 re-plan](replan-week-2.md): the parts of the MVP's scope ([proposal v3](../research/proposal-v3.md)) that no other milestone built. Its first part, uploads, was built in M4 ([decision 0060](../decisions/0060-attachments.md)).

## Goal

Someone who uses this every day beside their current tool doesn't hit a missing basic: they find a page by any word on it, keep the few pages they live in at hand, paste a link and see what it is, start a page from something better than blank, and open the app from their phone's Home Screen.

**Acceptance (from the proposal's MVP table):** server full-text search; favorites; embeds shown as link cards with previews; 10 starter templates; an installable PWA with a Home Screen prompt on iOS. Partners already use staging, so a sixth: nothing that works today gets worse (see "Not breaking what works").

## What already exists

- **Titles are on the device.** A member's device holds every page's and row's title outside other people's Private sections; a guest's holds those shared with them. No screen searches them.
- **Page bodies are on the server** as a snapshot and a log of updates (`page_bodies.page_body`, `page_update`). `storedBody` (`apps/server/src/imports/earlier.ts`) reads both in one statement. No text is kept apart from them.
- **Opening a page at a block** from its address (`#block=…`, M5 PR 2).
- **Link cards** (`linkCard` in `packages/editor`): a web address and an optional title, made from the `/` menu. The title is never filled in, so a card shows its address. Our servers have never fetched a page someone links to.
- **Writing whole pages on the server as a member**, with every check their own edits get: M4's imports (`apps/server/src/imports/write.ts`).
- **An offline shell** with a service worker (decision 0016). There is no web app manifest, no icon, and no request for durable storage. A tab left open never learns of a new version.
- **On a phone** the whole page list sits above the page (`styles.css`, below 720 px), so opening a page means scrolling past every page in the workspace.

## Scope

In M1b: the five features above, plus a phone layout and a notice when a new version is out, which an installed app needs.

Not in M1b: searching comments (question 2); searching the words of pages while offline (question 3); text inside uploaded files; typo correction; word stems ("meetings" doesn't find "meeting", though "meet" finds both); filters beyond a section; pictures and descriptions on link cards (question 4); rich embeds such as a playing video; saving your own page as a template, or a template gallery; favorites shared with a team; push notifications; native apps.

## Design

### Search: what a person sees

- Ctrl+K or Cmd+K, or Search at the top of the sidebar, opens a dialog. On a phone it fills the screen. Where the editor or a browser already uses that key, the pull request lists it, and the button still works.
- **Titles answer at once,** from the device, so they also work offline. Before anything is typed it shows the pages opened last, kept on this device per person and workspace, at most 20, and deleted wherever a person's other data on the device is.
- **The whole page answers a moment later,** from the server, under the titles: the page, the text around the match, and the match marked. Titles never move when these arrive, and a page listed above isn't listed again. Opening one goes to that block; one found by a row's cell opens the row.
- Every word must match, in any order, wherever it is on the page: one may be in the title, another in the text, a third in a row's cell. The beginning of a word is enough. Case and accents don't matter.
- It says which case it is: nothing found; only titles searched, offline or when the server can't answer; some pages still being prepared, after an update; or nothing to search for, when what was typed has no letters or digits.
- Pages in the trash aren't found.

### Search: words

**`packages/search`**, with no UI or database imports, holds the one way to turn text into words, used on both sides so titles and contents agree. Postgres's own splitting isn't used: measured on 17.6, it takes `東京都の会議メモ` as one word, so `会議` would find nothing. Owning it also means no Postgres extension and no difference between browsers. It gives each word with its place in the original text, so the match can be marked where a letter's plain form is longer or shorter (`ﬁ`, `İ`).

- **Latin, Greek and Cyrillic:** lower case, accents removed, and a small table for letters that don't come apart (ø, ł, đ, ß, æ, ı).
- **Other scripts keep their marks,** which are letters or vowels there: removing them would make か and が the same and turn हिन्दी into something else. Korean syllables stay whole.
- **Scripts written without spaces** (Chinese, Japanese, Thai, Lao, Khmer, Burmese) are kept as pairs of characters and single ones. A longer phrase is then checked against the page's text, since its pairs could be in different places.
- `user_id`, `user-id`, `C#`, `v1.2.3`, addresses and `getUserById` each get a line in the test table saying what finds them. A query is at most 200 characters and 10 words.

The server builds the `tsvector` and the query from those words itself. Words are always data, never query syntax.

### Search: the index

Migration 0027 adds `app.page_text`: the page and its workspace; its text block by block as `[block id, text]`; one `tsvector` of its title, its searchable cells and its text, weighted in that order; and the version of the word rules it was made with. It's never synced or published to PowerSync, and is deleted with its page.

- **What needs reading is written down by the database.** A table `app.page_text_due`, one row per page, is filled by triggers (built instead as a list the triggers add to and the worker folds into it, so no save waits on another: [decision 0073](../decisions/0073-search.md)) on the page's title, its stored body and updates, and its row's cells. A property deleted, restored or changed in type writes one row for its database, which the worker spreads over the database's rows, so an upload never marks 50,000 rows itself. Triggers, because text comes in by six ways (typing, uploads, imports, restores, repairs, the demo seed) and a missed one would leave a page unfindable with nothing to show it. The review measured the alternative, comparing every page every 2 seconds, at 380 ms for 100,000 pages, against 1 ms for this.
- **Only real changes count.** The page service writes the title with every save, the nightly sync upkeep writes titles and cells back unchanged, and opening a page touches its body's row. The triggers fire only when the value they watch differs.
- **What it costs typing** is one small write in the transaction that saves an update, already after the key press. PR 2 measures it, and the 5,000-block timings must not move.
- **A worker in `apps/server`,** leased as the notification runner is, takes pages as they fall due, 2 seconds after a change and at most every 10 while someone is typing. Fresh changes go before the catch-up of older pages. Teams take turns ([decision 0162](../decisions/0162-search-takes-turns.md)).
- **It can't keep old text over new.** Every change stamps the page's due row from one sequence, so no stamp is ever used twice. The worker reads the stamp first, then the page, and writes the text with that stamp unless text with a later one is stored. It deletes the due row only if the stamp is still the same. A page being typed in all day is therefore indexed as it goes, not only when it goes quiet.
- **It can't stop a page being saved or deleted.** The due table has no foreign key to the page: with one, the review got Postgres to refuse a save and a page's deletion for waiting on each other. The worker locks the page before the due row, and drops the row of a page that's gone. Both races are tests. (Built instead so that the worker never holds both: [decision 0073](../decisions/0073-search.md).)
- **Catching up:** every existing page is made due by the migration, and again whenever the word rules change. Reading takes 32 ms for a page of 5,000 blocks (262,000 characters) and 1.4 ms for 200 blocks (measured), one at a time with pauses. PR 2 states how long 10,000 pages take.
- **Limits,** each a test: a `tsvector` holds 1 MB and a word 2,046 bytes, its positions stop at 16,383, and Postgres refuses a NUL character. Text past a limit is left out from the end, long words are cut, NULs removed. A body that can't be read is logged by page id and leaves the list until it next changes; the rest go on.
- Text includes links' addresses, captions, code, tables, card titles and file names. Mentions and page links are kept as ids, and the device shows their names from what it holds, so a guest isn't told another guest's name in a result.
- **A row's text and web-address cells** are searched (question 1), but not those of a deleted property.

### Search: the answer

`POST /api/search` with the workspace and the words, never in the address, so they reach no log. It answers at most 30 results.

- **Access is in the same statement as the search:** a current member sees pages outside Private sections and their own Private ones; a guest, pages shared with them and rows of shared databases; nobody, a page in the trash. That is `bodyAccess` in `packages/access`, written for sets, and a property test holds the two equal over random workspaces. (`app.sees_page`, M5's version, doesn't look at the trash.)
- Nothing about what was left out is told: no counts, no "some results hidden", and ranking uses only what the person can see.
- **Speed:** against 50,000 pages of 300 words in one workspace, the slowest search, where every page matches, took 155 ms in Postgres (measured). One index serves every workspace, though, and nearly every search is for the beginning of a word: for a workspace of 5,000 pages among 100,000 of others, the review measured 226 to 524 ms left to Postgres's own choice, and 29 to 40 ms when the workspace's pages are picked out first. So the query does that. That way's cost grows with the workspace instead, so the benchmark covers both many workspaces and the largest, 50,000 pages. Target: under 300 ms at the API, for members and guests. A search is stopped after 2 seconds, and a person has 60 a minute.
- The client waits 150 ms after typing, cancels the request before it, and drops an answer to words no longer typed.

### Favorites

- A star on each page, database and row adds it to **Favorites** at the top of the sidebar; from there it's moved up or down, or removed, by mouse or keyboard. Favorites are each person's own: nobody else sees them, admins included.
- Migration 0026: `app.favorite`, one row per person and page (its id is both, so starring twice or on two devices leaves one), with a sort key, ties broken by id. Synced on the person's own stream and written through `/api/sync/upload`, checked by `packages/access` (you can read the page). At most 100 per workspace.
- **Losing access deletes it** in the same transaction, as M5's notifications do. The upload names the page, so it takes the workspace's access lock and can't cross a revocation. Removing a star always works, even for a page just lost. Trashing a page hides it from Favorites; restoring it brings it back.
- **A new app and an old server:** the server refuses a table it doesn't know, with the whole request. So the star shows only once the server has said it has favorites, remembered for offline use. The upload queue never waits for it.
- Adding the stream means PowerSync is redeployed, as for M5. The pull request says what devices download again.

### Link previews

When someone makes a link card, or turns a pasted link into one, our server reads that page once and the card gets its title. It's stored in the page's document as that person's edit, so it works offline, in history and for a link's viewers, and nothing is fetched when someone reads the page. The card shows the site's name from the address, as it does now. If the page can't be read, the card shows its address, and the block is there from the first moment: the title only fills it in, without becoming a step to undo.

- **The stored format doesn't change:** `title` is already in it. The first draft added a description. The review showed what that costs: an older page service refuses the new attributes, so it takes two releases, and going back a version would take whole blocks out of pages. No description is worth that now.
- Pasting a lone link still makes a link. A small offer to show it as a card goes away on the next key.
- A card made offline stays without a title; its menu can ask again.
- Imports don't fetch titles: an export with 5,000 links shouldn't make our server call 5,000 sites.

**Fetching an address a member chose is this milestone's riskiest code:** it could be aimed at our own database or the host's internal services. So:

- **Which addresses:** only `http` and `https`, on their usual ports, with no user name or password; no single-label, `.internal` or `.local` names; not our own site.
- **Only public machines.** IPv4 outside every private, loopback, link-local, carrier, multicast and reserved range. IPv6 only inside the public range `2000::/3`, less the parts that wrap IPv4 (6to4, Teredo). The review tried the usual list of refused ranges and six hostile addresses passed it, so IPv6 is a list of what's allowed. An address written as numbers is checked by itself, since Node never looks it up.
- **The address checked is the one connected to:** we resolve the name with a resolver of our own that has a time limit, check every answer, and connect to one of those, keeping the name for the site's certificate. No shared connections, no proxy taken from the environment. Each of at most 3 redirects is checked afresh.
- **Limits:** 5 seconds by the clock for everything, the lookup included; 512 KB, counted after decompression; HTML only; 5 at once. No cookies, and nothing naming the person, page or workspace. Nothing in the page is run.
- **What comes back** is at most 200 characters of plain text, cut between characters, without control or text-direction characters.
- **Who:** someone who can edit the page, at most 30 an hour, counted in the database so it holds across servers. Every failure gives the same answer after the same time, so it can't be used to map a network.
- `LINK_PREVIEWS=off` turns it off (question 8).

It uses Node's own `http`, `dns` and `net.BlockList`, with no new dependency; HTML is read by `parse5`, which the importer already uses. The security page says the linked site sees our server's address, and when, and that a one-time link pasted as a card may be used up by it.

### Templates

- **Ten, written by us:** Meeting notes, Weekly team plan, Project brief, Project tracker, Task board, Decision log, Team handbook, Onboarding checklist, Customer list and Content calendar. Five hold a database with views, and between them they show relations, a rollup and a formula (question 5).
- **`packages/templates`** holds them as our own document, property and view types, with placeholders for the day and the person. A test checks each against the schema, the update gate, the formula parser, and [the clean-room rules](../../CLAUDE.md).
- "New page" offers them after a blank page, and an empty workspace shows them first. A blank page is still one click, and still works offline; templates need a connection and say so. Members only, as imports are (question 9).
- `POST /api/templates` makes one upload, as the member, with every check their own edits get, into the workspace, a page they can edit, or Private. The bodies are written in the same transaction, and anything refused undoes all of it.
- **Asking twice makes one copy.** The device makes an id for the request and sends its own date, so "today" is the person's. The server keeps the id with the page it made, in that transaction, and answers a repeat from it; the same id for another template or place is refused. Two asking at the same moment get the same answer: the one that comes second reads the first one's record. It's kept per person, and stays if the page is deleted. The import's own record of operations can't do this: a repeat would carry a different sort key and be refused as a different change.

### The installed app

- **A manifest, icons and theme colors** in the workspace's page, written in at build time. The build also makes a copy of that page without them, served for read-only links; the import check has its own page already. The name is "Workspace" and the icon a neutral mark until the trademark search is done (question 6).
- **Install:** in Chrome and Edge, an Install item in the sidebar's footer where the browser offers it. On iPhone and iPad, where a page can't offer, a short note says how (Share, then Add to Home Screen), once, and never again after it's dismissed.
- **Durable storage:** `navigator.storage.persist()` is asked for once someone has signed in to the installed app, or on request. A "This device" panel shows whether it was granted, how much is kept, and which changes are waiting to be sent.
- On iPhone the installed app has storage of its own, apart from Safari: people sign in again, unsent changes in Safari stay there, and links in invites and emails open in Safari. The note says so. Codes by email work in it; Google sign-in is checked by hand.
- **New versions:** the app looks for one when it comes to the front and every hour. When one is ready it says "A new version is ready", with Reload and how many changes are still waiting to be sent. It never reloads by itself. The first visit, when the service worker takes over for the first time, isn't a new version. The files of the version before are kept, and looked in, until no tab uses them. The worker's version comes from its files' contents, not only their names, so a changed icon arrives. A missing file under `/assets/` answers 404 (today it answers with the app's page).

### Phones

Below 720 px the page list becomes a drawer opened by a button, and the page fills the screen. Search, the inbox, comments, history and dialogs open as full-height sheets. Table views scroll sideways inside themselves, never the page. Buttons are at least 44 px. The editor's menus stay above the on-screen keyboard. Every end-to-end test that opens the sidebar today also runs at 375 px in both engines, or the plan's PR says why not.

## Not breaking what works

- **Every pull request runs the whole end-to-end suite** in Chromium and WebKit, not only its own tests, and is reviewed independently (code, tests, edge cases and docs) before it's opened.
- **Old and new together.** An end-to-end test keeps a tab of the build before open while the server moves on, types in it, and loses nothing.
- **Migrating real data.** Each migration is tested on a database holding what the version before it wrote, not only an empty one.
- **The stored document format doesn't change.**
- **Sync limits.** Favorites add one bucket per person, against a limit of 1,000; search adds none. The 10,000-page acceptance timings (M2) run again at the end.
- **Dependencies:** none planned.

## Pull requests

1. **The installable app and favorites.** The manifest, icons, install, durable storage, new versions; migration 0026, the stream, the star and its list. First, because the 8-day iPhone storage test, open since week 0, can't start without it.
2. **Search.** `packages/search`, migration 0027, the triggers, the worker and its catch-up, `/api/search`, the dialog and recent pages. Reviewed twice: the server first, then the screen. Tests: the access property; words in eight scripts; words split between title, text and cell; a page edited, restored, imported, trashed and moved to Private; two workers at once; every limit; timings with many workspaces.
3. **Link previews.** The fetcher with its list of hostile addresses, names that change between check and connection, redirects inward, endless and compressed bodies, slow lookups; the card.
4. **Templates.** The package, the ten templates, the picker, the empty workspace.
5. **Phones and acceptance.** The phone layout, then the acceptance list, demo script, security page, timings, and an upgrade check on a copy of the demo data.

Each leaves the app working. None needs another, but 5 comes last.

## Risks

- **The fetcher** (above). It gets a review of its own by someone told to break it. On staging it's also worth limiting the server container's network, which is set in Coolify, not in this repo.
- **Triggers on the typing path.** If the index's triggers fail, so does saving. They write one row to a table nothing else refers to, and PR 2 tests them under concurrent saves, imports and deletions.
- **Text kept a second time.** `app.page_text` copies every page's words, Private pages included, inside the same database and backups. Deleting a page deletes it. Text taken out of a page leaves the index within seconds.
- **The index a moment behind:** a change is found within about 10 seconds of the server saving it, in normal use. Access never lags: it's checked as the search runs.
- **iOS** can't be tested here beyond its engine: the Home Screen, its storage and Google sign-in are hand checks on a real iPhone, and the 8-day storage test is still open from week 0.
- **Scope:** if M1b runs late, the cuts are the re-plan's: templates beyond 3 first, then the "This device" panel.

## Questions

1. **Are rows' cells searched?** Recommended: titles, page text, and text and web-address cells. People, dates, numbers and options are for filters.
2. **Comments?** Recommended: not yet. They'd crowd out pages, and each page lists its own.
3. **Offline.** Recommended: titles only. Searching the words of pages kept on the device would mean a second index on the device, for a case partners haven't raised. The proposal does mention one, so this moves it after the beta.
4. **Titles only on link cards.** Recommended: yes, with the site's name. A description needs a change to the stored format (above). A picture would be loaded from the other site by every reader, telling it who reads, or copied to our disk. Both can follow after the beta.
5. **The ten templates.** Is the list right for your partners? The list is easier to change before PR 4 than after.
6. **Name and icon on the Home Screen.** Recommended: "Workspace" and a neutral mark, changed once the name is cleared. An icon already on someone's Home Screen may keep the old one until they add it again.
7. **The phone layout,** which the re-plan didn't count. Recommended: yes, in PR 5; without it the installed app isn't worth installing. It adds about a day.
8. **Link previews on by default?** Recommended: yes, with a setting for whoever runs the server. They're the one feature here that makes our server contact other sites because a member asked.
9. **Guests.** Recommended: they can search what they can see and have favorites, but templates are for members, as imports are.

## The review

An independent reviewer read the first draft against the code and ran experiments. It changed: link cards keep the stored format, with a title only; the search index covers titles, cells and text together, is told of changes by the database, and is kept by workspace; words are split with care for scripts the first draft would have damaged; templates have their own record of repeated requests; the fetcher allows IPv6 by list and limits name lookups; the app looks for new versions, which nothing made it do; and the installable app comes first. A second look at the result found four more problems, in the index: a deadlock with deleting a page, stamps that could repeat, upkeep that would have re-read every page each night, and a speed figure that didn't hold for the beginnings of words. Those are settled above.
