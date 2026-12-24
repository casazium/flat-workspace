# M1b acceptance: which tests show each item

Each acceptance item from [the M1b plan](m1b-workspace.md), with the tests that show it. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit at a desktop's size, and again at a phone's (375 px, by touch), against all four services and Postgres in CI. Line numbers are where each test starts, as of M1b PR 5.

## Server full-text search

- `apps/web/e2e/search.spec.ts:28` a member finds a page by words in it, from the editor's keys, and it opens at the block; `:61` a guest finds words of pages shared with them and nothing else; `:86` on a phone it fills the screen, and offline it searches titles and says so.
- **Access held equal to the rules:** `packages/db/src/access.test.ts:120` `READABLE_PAGES_SQL` equals `bodyAccess` for every person over random workspaces; `:164` nothing in the trash or another member's Private section; `:182` a guest follows a database to its rows but not to a row's parent. `apps/server/src/search/route.test.ts:129` a guest finds only shared pages and rows; `:185` nothing in the trash, someone's Private section or another workspace.
- **Words in any script:** `packages/search/src/words.test.ts:29` words found by their beginning in Latin, Greek, Cyrillic, Arabic, Hebrew, Devanagari, Korean, Chinese, Japanese and Thai; `:45` marks that are part of letters are kept; `:52` text without spaces is split into characters and pairs; `:147` mixed scripts split where the writing changes. `apps/server/src/search/route.test.ts:161` Japanese found by a phrase through the API.
- **Words split between title, text and cell:** `apps/server/src/search/route.test.ts:133` every word is needed, one in the title and another in the text or a cell; `:145` a row's matching cell is shown; `:153` a title match ranks above one in the text.
- **A page edited, restored, trashed and moved to Private:** `packages/db/src/search.test.ts:54` a page made, renamed, typed in, its body replaced or a row's cells changed is due to be read again; `:95` so are a database's rows when a property changes. `apps/server/src/search/route.test.ts:243` results follow the trash, a restore and a move to Private at once; `:254` an edit is found once read again, and removed words are gone. An import writes bodies and rows through the same tables, so `:55`'s triggers cover it; no test names an import.
- **Two workers at once:** `apps/server/src/search/indexer.test.ts:235` every page read exactly once; `:224` a leased page goes to nobody else; `packages/db/src/search.test.ts:246` two servers fold at once, each change due once.
- **Limits:** `apps/server/src/search/route.test.ts:178` a query over 200 characters is refused; `:192` 60 searches a minute each; `:200` a search that takes too long is stopped; `:276` at most 30 results. `apps/server/src/search/text.test.ts:148` a page's words stay under Postgres's limits.
- **The triggers on the typing path:** `packages/db/src/search.test.ts:194` a save never waits on another transaction's save of the same page; `:253` a page deleted while another transaction saves to it, and neither refused; `apps/server/src/search/indexer.test.ts:251` pages renamed, typed in and deleted while workers read them, none left unread.

## Favorites

- `apps/web/e2e/favorites.spec.ts:18` favorites and their order follow a person to another device, and nobody else sees them; `:54` a guest who loses a page loses its star, and it doesn't come back when the page is shared again; `:72` a star made offline shows at once and is sent later (Chromium; Playwright's WebKit runs no service worker).
- **Checked on the server:** `apps/server/src/upload/favorites.test.ts:102` a page the person can't see is refused exactly like one that doesn't exist; `:116` nobody stars for someone else; `:140` 100 stars in a workspace, and one more refused; `:210` a star sent during its person's removal waits, then is refused.
- **Following access:** `packages/db/src/favorites.test.ts:36` a removed member's stars go; `:44` a guest's go with the share; `:53` everyone's but the owner's go when a page moves to Private.
- **Synced to its person alone:** `apps/server/src/powersync-favorites.test.ts:99` a star reaches the person's other device; `:112` nobody else's arrives; `:126` stars of a lost page are taken away. The stream is one bucket per person, of PowerSync's 1,000 ([decision 0072](../decisions/0072-favorites-and-installed-app.md)).

## Link cards with previews

- `apps/web/e2e/link-previews.spec.ts:38` a card made from the menu gets its title, and keeps its address when there's none; `:64` a pasted link stays a link, with an offer to show it as a card; `:79` someone who can only read is offered no **Get title**.
- **Hostile addresses:** `apps/server/src/previews/address.test.ts:42` private, loopback, link-local and reserved IPv4 however written; `:74` IPv6 outside the public range; `:102` local names; `:112` other schemes, credentials and ports. `apps/server/src/previews/fetch.test.ts:131` a name with any private answer is refused before connecting.
- **Names that change between check and connection:** `apps/server/src/previews/fetch.test.ts:202` it connects to the address it checked, never a second answer; `:219` over IPv6 too.
- **Redirects inward, endless and compressed bodies, slow lookups:** `fetch.test.ts:145` a redirect inward, or past the limit, is refused; `:255` an endless page is read to its limit; `:274` the limit counts after decompression; `:234` a lookup that never answers; `:241` a silent server or a byte-at-a-time body.
- **Answers alike, and limits:** `apps/server/src/previews/route.test.ts:111` every failure answers "no title" once its time is up; `:160` a refusal and a timeout answer at the same moment; `:147` 30 an hour each; `:198` of two at once, only one takes the hour's last; `:127` someone who can't edit is refused before any fetch.
- **`LINK_PREVIEWS=off`:** `route.test.ts:119` the route isn't there; `apps/server/src/config.test.ts:90` on unless told off.

## Ten starter templates

- `apps/web/e2e/templates.spec.ts:15` an empty workspace offers the templates first, and Project tracker arrives whole, linked and counted; `:39` from the sidebar into Private, dated; `:54` offline, the templates are off and a blank page works; `:70` a guest gets none; `:79` an answer lost and tried again opens the one copy (Chromium; Playwright's WebKit doesn't route the app's requests).
- **The templates:** `packages/templates/src/index.test.ts:92` the plan's ten, in order; `:113` every body loads in our schema; `:148` every formula and rollup computes; `:162` Project tracker counts tasks through its two-way relation.
- **The server's copy:** `apps/server/src/templates/route.test.ts:122` each of the ten copied whole; `:185` a repeated request answers with the same page; `:195` one copy when it arrives twice at once; `:266` the same id for another template or place is refused; `:206` guests are refused; `:237` and a place the person can't add to; `:297` nothing kept when any part is refused; `:335` 20 a minute each.
- **The picker:** `apps/web/src/workspace/TemplatePicker.test.tsx:50` a blank page first, then the ten; `:74` a retry keeps its request id; `:97` offline, a blank page still works.

## The installable app, with the Home Screen note on iOS

- `apps/web/e2e/installed.spec.ts:76` the workspace's page is installable, with a manifest and icons that load; `:151` a read-only link's page isn't; `:188` an iPhone is shown how to add it to the Home Screen, once.
- `apps/web/src/install/device.test.ts:45` Install where the browser offers it; `:73` an iPhone's steps until dismissed for good; `:102` durable storage asked for and reported. `apps/web/src/install/updates.test.ts:60` a new version is told of; `:68` looked for at the front and hourly; `:102` a first visit is no news. `apps/web/src/offline/sw.test.ts:112` a new worker takes over without deleting the version before; `:127` files go only once no tab runs them.
- **This device:** `apps/web/src/workspace/Workspace.device.test.tsx:91` says a new version is ready and reloads only when asked; `:131` lists what is waiting and how much is kept.
- **By hand on a real iPhone,** still to do: [the list](../demos/m1b-app-and-favorites.md#on-a-real-iphone), with the 8-day storage test.

## Phones

- `apps/web/e2e/phone.spec.ts:32` the page list is a drawer, open at the start and closed on a page, opened by its button and closed by Escape or a tap beside it; `:63` comments are a full-height sheet, and a thread starts on the text chosen; `:90` Share and Move fill the screen; `:108` nothing scrolls the page sideways, and a wide table scrolls inside itself; `:125` Tab passes a closed drawer by; `:143` what a finger touches is 44 px; `:160` the editor's list stays inside the window; `:178` past 720 px the list is beside the page again.
- `apps/web/src/workspace/Workspace.phone.test.tsx` the drawer's rules, focus, the sheets for comments and history, and the desktop untouched; `apps/web/src/workspace/menuPlace.test.ts:39` the list opens above a line the keyboard would cover it under; `:54` and moves when the keyboard comes.
- **Every other end-to-end test also runs at 375 px,** in Chromium and WebKit (the `-phone` projects, CI's `e2e-phone` job; since [decision 0127](../decisions/0127-a-ci-job-for-each-browser.md), the jobs whose names start `e2e (chromium-phone` and `e2e (webkit-phone`). One is skipped at that size: `apps/web/e2e/views.spec.ts:90`, a card dragged with the mouse to a board's last column, which at 375 px is off the screen; the board doesn't scroll while a card is dragged. On a phone a card is moved by a long press and a drag to a column in view (`views.spec.ts:171`, which runs at both sizes), or by opening it and setting its value. The skips that hold at every size hold at 375 px too, for the same reasons: WebKit in Playwright runs no service worker (`favorites.spec.ts:75`, `installed.spec.ts:94` and `:162`, `m1.spec.ts:156`) and doesn't route the app's requests (`offline.spec.ts:180`, `templates.spec.ts:80`), and Linux WebKit on CI can stall on a later page load (`needsAnotherLoad`, decision 0026).

## Nothing that works today gets worse

- **Every end-to-end test, at both sizes, in both engines:** 137 tests, run locally on 2026-12-13 against this branch, each project in full:

  | project | passed | skipped | failed |
  | --- | --- | --- | --- |
  | `chromium` | 129 | 8 | 0 |
  | `webkit` | 123 | 14 | 0 |
  | `chromium-phone` | 136 | 1 | 0 |
  | `webkit-phone` | 130 | 7 | 0 |

  The desktop projects skip `phone.spec.ts`'s 8 tests, which run only at 375 px; WebKit's other skips are those listed under "Phones". `webkit-phone`'s one failure in the first full run (favorites' keyboard order, where a tap leaves no button focused, as on iOS) was fixed in the test and passes in all four projects since. CI runs the same in its `e2e` and `e2e-phone` jobs.
- **Old and new together:** `apps/web/e2e/installed.spec.ts:93` a tab open over a new version keeps its files, says so, and loses nothing on Reload (Chromium; WebKit runs no service worker in Playwright).
- **Migrations on what the version before wrote:** `packages/db/src/search.test.ts:108` 0027 on a database of pages makes each due for a catch-up; `packages/db/src/templates.test.ts:53` 0029 leaves such a database as it was. 0026 and 0028 only add tables; all four ran on the demo data below.
- **A server without favorites:** `apps/web/src/workspace/Workspace.favorites.test.tsx:88` no star is offered, and nothing breaks.
- **The stored document format** didn't change in M1b.

### The upgrade check

Two copies of what the version before M1b (2d45a8a, M5 complete) wrote, each upgraded with this branch's `pnpm --filter @workspace/db migrate` (0026–0029 applied) and then checked by a script run once against it (search's catch-up, a search as each workspace's member, templates copied twice into each, the copies indexed, no favorites yet). The script isn't kept: what it checks is each feature's own tests, run here on old data.

- **The demo data:** the old version's demo seed (4 pages, 2 databases, 9 rows, an invite and no account). 15 pages and rows indexed in 58 ms, none failed, nothing left due. With no member yet, the search and template steps had no one to act as.
- **What the old version's whole end-to-end suite leaves behind:** its 108 Chromium tests, passed, then the database copied: 98 workspaces, 175 accounts, 6,180 pages and rows, comments, shares, links, imports, Private pages and the trash. 6,180 indexed in 10.0 s, none failed, nothing left due; a word of a page's title found that page as a member in all 61 workspaces with such a title; meeting notes and the project tracker copied into 10 workspaces, a repeated request returning the first copy each time; the 100 pages copied indexed once the worker folded their changes; no favorites.

## Speed

All on one Apple M4 Pro, localhost, the end-to-end stack; median / p95 in milliseconds.

**The 10,000-page timings** (`pnpm --filter @workspace/web bench:rows`, [spike log section 9](../spikes/spike-b-row-sync.md)), run on this branch, on its base (PR 4, 18d2547) and on the version before M1b (2d45a8a), one after another on 2026-12-13:

| measure | engine | before M1b | PR 4 | this PR |
| --- | --- | --- | --- | --- |
| join until 10,000 pages are listed | Chromium | 993 / 1,014 | 990 / 1,003 | 996 / 1,013 |
| | Chromium 4× | 1,486 / 1,500 | 1,512 / 1,519 | 1,520 / 1,537 |
| | WebKit | 1,636 / 1,650 | 1,800 / 1,805 | 1,767 / 1,812 |
| rename on screen | Chromium | 247 / 367 | 239 / 244 | 245 / 248 |
| | Chromium 4× | 531 / 555 | 545 / 567 | 554 / 691 |
| | WebKit | 387 / 399 | 412 / 439 | 310 / 423 |
| server edit on screen | Chromium | 585 / 627 | 617 / 623 | 618 / 619 |
| | Chromium 4× | 668 / 1,150 | 1,156 / 1,251 | 1,139 / 1,240 |
| | WebKit | 646 / 671 | 592 / 611 | 597 / 614 |
| reopen until 10,000 are listed | Chromium | 438 / 450 | 468 / 470 | 456 / 473 |
| | Chromium 4× | 435 / 458 | 458 / 464 | 458 / 467 |
| | WebKit | 918 / 936 | 1,035 / 1,065 | 1,010 / 1,020 |
| reopen offline | Chromium | 303 / 310 | 313 / 316 | 313 / 315 |
| removal until none are listed | Chromium | 1,201 / 1,233 | 1,176 / 1,222 | 1,170 / 1,218 |
| | WebKit | 205 / 222 | 214 / 224 | 214 / 223 |

What they say:

- **This PR changes none of them:** each is within the spread of a second run of this branch (PR 4's column and this one's differ by about as much as two runs of either).
- **WebKit takes about 10% longer to join and to reopen since M1b began,** in every run: 1,636 to about 1,790 ms, and 918 to about 1,020 ms, from the streams M1b added (favorites, recent pages) being synced and opened beside the page tree. Chromium's are within 5%. Not fixed here; noted for M2's own follow-up on WebKit's IndexedDB (spike log section 9, finding 4).
- **The 4× server edit lands at about 600 or about 1,200 ms,** in every version, by when the edit falls against the sync service's checkpoint; the median moves with how many runs land late.
- **Since M2 measured them (2026-12-10), Chromium's removal went from 248 to about 1,200 ms and the server edit from 392 to about 600.** Both were already so before M1b, so they come from M3–M5's streams, not from this milestone. Recorded as a follow-up.

**Search** (`node apps/server/src/search/bench/bin.ts`, decision 0073; 200 workspaces of 100 pages and one of 50,000; 40 runs each), on this branch:

| search | median ms | p95 ms |
| --- | --- | --- |
| member, 50,000 pages, a common word | 198 | 262 |
| member, 50,000 pages, a rare word | 87 | 92 |
| member, 50,000 pages, two words / a short prefix / a phrase | 196–200 | 202–208 |
| member, 50,000 pages, nothing found | 64 | 66 |
| guest, 50,000-page workspace | 135 | 143 |
| member, 100-page workspace | 7 | 8 |

The worst p95 is 262 ms, under the 300 ms target at the API, and in line with decision 0073's figures. Catching up 70,000 pages took 2.47 ms a page.
