# 0073: Search

- Status: accepted
- Date: 2026-12-13
- Evidence: `packages/search/`; `packages/db/migrations/0027_search.sql`; `packages/db/src/access.ts` (`READABLE_PAGES_SQL`); `apps/server/src/search/`; `apps/web/src/workspace/SearchDialog.tsx`, `Workspace.tsx`; `apps/web/src/offline/local.ts` (recent pages); `apps/web/e2e/search.spec.ts`; `apps/server/src/search/bench/bin.ts`
- Plan: [M1b](../design/m1b-workspace.md), PR 2 of 5

## Context

The plan's "Search" sections say what a person sees, how text becomes words, how the index is kept and how the answer is made. This record keeps what building it decided where the plan left a choice, and the places where it does something other than the plan said, with why.

## Decision: words

- **`packages/search` is the one way text becomes words,** on the device for titles and on the server for everything. It has no dependency: Unicode's own data comes from the JavaScript engine (`\p{Script_Extensions=…}`, normalization), so no table is copied in.
- **Folding:** NFKD, lower case, then marks are removed only when the letter they sit on is Latin, Greek, Cyrillic or common and not from a script written without spaces. That keeps half-width katakana's voicing mark (`ｶﾞ`), which Unicode files under "common". A small table then folds the letters that don't come apart (ø ł đ ß æ œ ı ς ð þ ħ). `й` stays itself: in Russian it is a letter, not и with a mark.
- **Scripts written without spaces** become single characters and pairs. A quoted phrase, or a run longer than two characters, is checked against the text after Postgres has found candidates.
- **Anything not a letter, digit or mark ends a word,** and camel case is kept in parts too: `user_id` is found by `id`, `v1.2.3` by `v1.2` or `2`, `getUserById` by `user`. The table of what finds what is in `words.test.ts`. A query is read up to 200 characters and 10 words, a word up to 64 characters, and the rest is left out. The API refuses a query over 200 UTF-16 units, as the search field counts them, so the field never sends one it would refuse.
- `WORD_RULES` is the rules' version, stored with each page's text. A change to it makes every page due again when the server starts.

## Decision: the index

- **Every word is stored at position 1 with its weight** (`'word':1A`). Postgres keeps a weight only on a position, and positions aren't used: phrases are checked in JavaScript, where scripts without spaces can be handled. One position per word also keeps far under the 16,383-position and 1 MB limits; a page's words stop at 900,000 bytes, title and cells first, the body last.
- **The words have a narrow table of their own,** `app.page_words`, written in the same statement as the page's text (`app.page_text`, its blocks and cells) and only when that is, and **compressed with lz4.** The first benchmark missed the target: in a workspace of 50,000 pages, a common word matched 48,000, and Postgres read each one's row whole (blocks included, 56 MB) and unpacked its words twice, once to match and once to rank: 420 to 500 ms. Words alone, with lz4, took 132 ms for the same search (measured on the same data, Postgres 17.6). lz4 is built into the `postgres:17.6` image that development, CI, staging and Coolify use; a Postgres built without it can't run this migration.
- **No GIN index.** The query picks the workspace's readable pages first and tests those, as the plan's measurements said to. A GIN index would only tempt the planner back to the slow way for prefix searches.
- **The triggers only add a row to `app.page_text_changed`, a list with no keys,** where the plan had them write `app.page_text_due` itself. Writing the due row took its lock until the save committed, so a save of a page waited for any other transaction still saving it: CI caught `apps/sync`'s store test hanging on exactly that. Adding a row waits for no one. The worker folds the list into the due pages (`app.page_text_fold()`) before each round and at least once a second during one, giving each changed page a new stamp and the same 2- and 10-second timing, measured from when each change was written down. So a change is due at most about a second later than the plan's design would have made it.
  - Folds take 50,000 changes at a time, each batch in its own transaction, so a backlog left while no worker ran (the list grows by one row a save until one does) never holds the due rows for long. One fold runs at a time on all servers (an advisory lock).
  - The list is emptied every second, so it is vacuumed by row count rather than by share, and its file is never shortened: shortening takes a lock every save would wait on.
- **The worker never holds the page's row and its due row at once,** where the plan said it would lock the page first. It claims a due row (`FOR UPDATE SKIP LOCKED`, leased 60 seconds) and commits, reads the page with no lock, writes the text in a statement that keeps a later stamp's text, and then, in its own transaction, deletes the due row only if the stamp is unchanged. Folding, spreading a database and marking pages of old word rules each write many due rows in one statement, always in page id order, so they can't wait on each other in a circle; claiming and settling touch one row. A page deleted meanwhile makes the text's insert fail on its foreign key, which the worker takes as "gone" and settles. Both races are tests (`packages/db/src/search.test.ts`, `apps/server/src/search/indexer.test.ts`).
- **A body that can't be read, or text Postgres won't store,** is logged by page id and its due row deleted; the next change to the page makes it due again. Its old text, if any, stays searchable. Text is cleaned first so this shouldn't happen: no NUL, and half of a surrogate pair becomes U+FFFD, in text and in mentions' ids alike.
- **Compacting a page's body makes it due again,** though its text is the same: the trigger sees new bytes. That is one more read per compaction, which is cheap, and keeps the trigger simple.
- **Mentions and page links are stored as markers** (`U+E000 kind U+E001 id U+E002`) and never become words. The client names them from what the device holds, or says "someone" and "a page".
- Database property changes are folded into `app.database_text_due`, one row per database; the worker spreads them over the rows before each round, so one upload never writes 50,000 rows.
- **Catch-up pauses 20 ms between pages,** so it never takes the database from people using it. Fresh changes go first. Teams take turns, a page each, so one team's import doesn't hold up another's typing ([0162](0162-search-takes-turns.md)).

## Decision: the answer

- **Access is `READABLE_PAGES_SQL`,** in `packages/db`, held equal to `bodyAccess` by a property test over 120 random workspaces. Writing it found one case the plan's sentence missed: **a guest's own Private pages are readable** to them, as `bodyAccess` says (a guest can make Private pages). M5's `app.sees_page` leaves those out, and doesn't look at the trash; it is unchanged here, since it decides notifications, not search, but the two now disagree on that case.
- **Ranking is `ts_rank` with title over cells over text,** then page id, so the same search gives the same order.
- **Where a result opens** is the block where the most words match, with mentions' and page links' markers blanked first, so searching "page" or "user" doesn't pick a block for its link.
- **Phrases are checked in JavaScript on the best 90 candidates.** A phrase that holds only on a page ranked lower than that is not found. Searches for a phrase are rare, and the more words, the fewer candidates; adding a word finds it.
- **"Some pages are still being prepared"** is said only while catch-up rows remain among the pages the person can read: a page typed in a moment ago is not news.
- **429 and 503 are titles-only answers on the client,** said as "the server couldn't search just now". 0 (no network) is said as offline.
- The answer has `cache-control: no-store`; the words travel in the body, never the address.

## Decision: the dialog

- **Ctrl+K and Cmd+K open it everywhere,** the editor included: neither the editor nor the app used that key. Some browsers use it for their own search box, and give it up when the page takes it, as here. The Search button at the top of the sidebar always works.
- **Titles are ranked:** those beginning with the first word first, then shorter, then alphabetically; at most 20. They come from the sidebar's pages, the person's Private pages, and the rows of the databases among them, read from the device when the dialog opens.
- **Recent pages** are kept in the device's local storage (`fw1:recent:<user>:<workspace>`), at most 20, newest first, only pages that opened. They are deleted with the rest of a person's device data: on sign-out and when the device opens for someone else.
- **It keeps the keyboard:** Tab stays in the field, a click on a heading or the status leaves it there, and Enter or an arrow pressed while an input method is converting (Japanese, Chinese, Korean) is the input method's. Ctrl+K works on keyboard layouts whose K key types another letter.
- **It asks the server only when the words change:** a space more, or another letter case, is the same question, and the workspace drawing itself again doesn't ask again.
- **Rows' titles join the list a moment after it opens,** read from the device as it opens. A row listed under Titles or Recent can appear then and move the titles below it, once.
- **Recent pages of a workspace someone was removed from** stay until they sign out or the device opens for someone else. They are page ids, shown only for pages the device still holds, so they show nothing.
- On a phone (under 720 px) it fills the screen, with 44-pixel rows.

## Consequences

- **Measured** (`node apps/server/src/search/bench/bin.ts`, an Apple-silicon laptop, Postgres 17.6 in Docker; 200 workspaces of 100 pages and one of 50,000; 40 runs each). Times are of `search()`, the API's whole query, without HTTP:

  | search | median ms | p95 ms |
  | --- | --- | --- |
  | member, 50,000 pages, a word on 96% of them | 212 | 216 |
  | member, 50,000 pages, a rare word | 104 | 107 |
  | member, 50,000 pages, two words / a phrase / two letters | 212–214 | 216–217 |
  | member, 50,000 pages, nothing found | 87 | 89 |
  | guest with 20 pages shared, 50,000-page workspace | 133 | 138 |
  | member, 100-page workspace | 7 | 7.5 |

  Before the words had a table of their own, the same run's worst p95 was 498 ms. A search's time grows with the size of the workspace, not with the others on the database.
- **Catching up 10,000 pages** takes about 26 seconds of reading (2.6 ms a page, measured over 70,000), plus the 20 ms pauses: about 4 minutes in all. Until then searches say some pages are still being prepared, and titles answer as always.
- **What it costs typing:** writing an update to a 5,000-block page's log took 0.34 ms with the trigger and 0.33 ms without (median of 500 each, alternating, twice), so the 5,000-block timings don't move. (The first version, which wrote the due row from the trigger, measured 0.81 against 0.78 ms over a whole save; it is the lock, not the time, that made it change.)
- The migration makes every existing page due; on the staging data that is a few minutes of background work after the deploy.
- The index isn't synced: nothing changes for PowerSync or the devices' rows.
- What isn't searched: comments, file contents, formula results, and properties other than text and web addresses.
