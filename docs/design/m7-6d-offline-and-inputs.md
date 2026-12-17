# M7 PR 6d: signing out offline, and the review's smaller items

Status: **built** ("As built", at the end). Approved 2026-12-17 with both recommended answers (clear now and finish the sign-out later; on expiry keep only unsent work), after a review that changed it ("The review"). Where they differ, "As built" wins over "The review", and both win over the sections before them. It follows [the security review](../security-review.md)'s "Left for later PRs" rows for 6d: V14.3.1 (Medium), and V5.2.2, V4.1.1, V2.1.1 and V8.1.2 (Low). All five are "Partly" today.

## 1. Signing out offline (V14.3.1)

### What happens today

`finishSignOut` (apps/web/src/workspace/Workspace.tsx) calls `POST /api/auth/sign-out` first. If the server can't be reached, it throws before clearing anything. So the device keeps the person's rows, page copies, recent pages and cached files, and the session stays signed in, both on the server and in the app. The person sees an error and is still signed in.

A session that merely expires keeps the person's rows and page copies until someone signs in on the device. That is on purpose: changes waiting to upload are sent when the same person signs in again. But it also keeps everything else they had.

### Why it isn't just "clear anyway"

The session cookie is `HttpOnly`, so script can't delete it. The service worker can't either: cookie APIs don't reach `HttpOnly` cookies. Offline, only the server can end the session, and it can't be reached.

So a device cleared offline still holds a valid cookie. Someone who later opens the same browser profile while online would be signed in as the person, on the server, though nothing of theirs is left on the device.

### The design

**Signing out offline clears the device at once, and finishes the sign-out on the server at the first chance.**

1. **Offline, the device is cleared anyway.** When the sign-out request fails because the server can't be reached (status 0), the app does everything it does after a sign-out:
   - deletes the rows, page copies, recent pages and cached files;
   - forgets who was signed in (`local.forget()`).

   Changes that haven't reached the server are asked about first, as today: "Sign out anyway" deletes them.
2. **It records a pending sign-out** in localStorage (`fw-signout-pending`: the time, and no names or ids). This is stored separately from the data that was just cleared.
3. **Every load checks it first.** Before `GET /api/account`, a load with a pending sign-out calls `POST /api/auth/sign-out`:
   - on success, or a 401, it clears the marker and shows sign-in;
   - still offline, it shows sign-in, and the marker stays.

   It never loads the account while the marker is there, so the valid cookie is never used by the app.
4. **Tabs left open:** every tab listens for the marker's `storage` event and goes to sign-in, as a tab does today when another signs out.
5. **The person is told:**
   - **What it said:** "Signed out on this device. The server will be told the next time this device is online. To end the session now, use This device → Sign out everywhere else from another device."
   - **Where:** on the sign-in screen while the marker is there.
   - **What it gives them:** the session list from PR 6b is how they end it from elsewhere.
6. **`Clear-Site-Data: "cache"`** on the sign-out response:
   - **What it does:** clears the browser's HTTP cache for the site, where copies of private API answers and attachments may be. The attachment cache is our own and is cleared already.
   - **Why not more:** not `"storage"`, which would also remove the service worker and other tabs' databases while they're open. Not `"cookies"`, which clears every cookie on the registrable domain, including other sites under it. Better Auth's own `Set-Cookie` already deletes the session cookie.

**What still can't be helped:** someone with the device and the browser profile, before it goes online, holds the cookie. They could use it without the app, for example with the browser's developer tools. The decision record says so, and says that "Sign out everywhere else" from another device ends it. It is the same exposure as a device left signed in today. It is better than now, because the data is gone from the device.

### Sessions that expire

When a load finds the session ended (401) and the person didn't sign out:

- **Unsent changes:** the rows are kept only if the person's upload queue holds changes, so those changes are sent when they sign in again (today's purpose). Otherwise the rows are deleted.
- **Page copies:** the person's page copies are deleted, except those holding unsent edits, which are already kept today for the same reason.
- **Recent pages and cached files** are deleted.

This keeps what the person would lose and nothing else.

## 2. Inline images' extensions match their type (V5.2.2)

- **The problem:** an image's type comes from its bytes, but its name is kept as sent. So a PNG named `x.html` is served inline as `image/png` under the name `x.html`, and saving it gives a file that opens as HTML on the person's computer.
- **The fix:** an upload or imported file whose bytes make it an image keeps its name only when the extension matches. Otherwise the right extension is added, in `safeName`'s 255-character limit: `x.html` becomes `x.html.png`, and `photo` (no extension) becomes `photo.png`.
- **Accepted extensions:**
  - PNG: `.png`;
  - JPEG: `.jpg`, `.jpeg`, `.jpe`, `.jfif`;
  - GIF: `.gif`;
  - WebP: `.webp`;

  all compared without regard to case.
- **Files that aren't images** keep their names. They are only ever downloaded as `application/octet-stream`, with `Content-Disposition: attachment`, and what the person's computer does with a name it chose is not ours to decide. The decision record says V5.2.2 is met for what we serve inline, and why the rest is left alone.
- **Files already stored** keep their names. Names are applied when files are added, not rewritten.

## 3. A plain answer for a GET to `/sync` (V4.1.1)

- **Today:** a GET to `/sync` that isn't a WebSocket upgrade gets Hocuspocus's "Welcome to Hocuspocus!" as `text/plain` with no charset.
- **The fix:** apps/sync's `onRequest` answers every plain HTTP request itself:
  - (Superseded: 400, see "The review".) 426 Upgrade Required, `text/plain; charset=utf-8`, "This address is for the page-body connection (WebSocket).", with `Upgrade: websocket`, `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`;
  - then it stops Hocuspocus's default reply, as its hook allows.
- **Health checks** use the process and its port, not an HTTP 200 from `/sync`. The compose files and Caddy are checked for any that do.

## 4. security.md: input rules, and who may read and change what (V2.1.1, V8.1.2)

- **"Input rules":** one table of every input a person or client sends, with its structure and limits, taken from the code.
  - **Inputs:** page bodies, block attributes, titles and names, cells by property type, formulas, uploads and imports, invite and sign-in fields, API tokens' and OAuth clients' fields, AI prompts, link cards, the MCP tools' arguments.
  - **Each row says:**
    - the limit;
    - where it's enforced (file);
    - what happens past it (refused with which status, or cut).
- **"Who may read and change what":** a table by role (owner, admin, member, guest with each share level, read-only link viewer, API token and MCP client, AI agent).
  - **Columns:** pages, page bodies, databases' rows and cells, comments, history, members and invites, billing, settings, files.
  - **Each cell says:** read, write, or neither, and any field held back (a guest never sees other guests; a link's token hash never syncs; link viewers get no rows or presence).
  - **Sources:** taken from `powersync/sync-config.yaml`, `apps/server/src/upload/changes.ts` and `packages/access`.
  - **Checked by a test:** a test reads the sync config and fails if a table syncs that the document doesn't name, so the document can't fall behind silently.

## Tests

All three suites in each file.

- **Offline sign-out (web):**
  - sign-out with the server unreachable clears rows, page copies, recent pages and the attachment cache, sets the marker, and shows sign-in with the message;
  - the next load with the marker signs out before asking for the account, never calls `/api/account` while it fails, and clears the marker on success or 401;
  - another open tab goes to sign-in on the marker's `storage` event;
  - unsent changes are still asked about first;
  - a sign-out that fails with a server error (500) is not treated as offline: the device is kept, as today.
- **Expiry (web):**
  - a 401 with nothing unsent deletes the rows;
  - with unsent changes, the rows are kept;
  - page copies with unsent edits are kept, and the rest go.
- **Server:** the sign-out answer carries `Clear-Site-Data: "cache"`.
- **Names:**
  - each image type with each accepted extension, in any case, is kept;
  - a wrong extension, none, or a trailing dot gets one added;
  - a name of 255 characters is cut so the extension fits;
  - Unicode names work;
  - non-images are unchanged;
  - an import's images too.
- **`/sync`:** (superseded: 400) a plain GET gets 426 with the type and charset; the WebSocket path is unchanged.
- **The field table:** the test above, and one that fails for a table the document names but the config doesn't.

## Docs

- **Decision 0098** (signing out offline, and names): the marker, what it can't help, `Clear-Site-Data`, the expiry change, and image extensions.
- **The security review:**
  - V14.3.1, V5.2.2, V4.1.1, V2.1.1 and V8.1.2 to Met, where the build earns it;
  - the 6d rows, the OWASP line for A01, and the totals.
- **docs/security.md:** the two new sections, and the offline sign-out in "This device".
- **docs/tasks.md.**

## Not in this PR

- **Vitest 4, and PowerSync past ws 8.22:** dated rows of their own.
- **Short-lived sessions or an idle limit:** decided in 6b, as accepted.

## The review

An independent reviewer read this plan against the code. What changed:

- **The pending sign-out is checked by the API client, not the workspace's load.**
  - `api.ts` sends the pending sign-out before any request that uses the session. That covers every route, including `/oauth/authorize` (consent) and `/invite`, which don't go through the workspace's load.
  - Otherwise, someone holding the device could grant an OAuth client access as the person.
- **Signing in clears the marker first.** The pending sign-out is sent before a code is requested or Google is followed, and every successful sign-in clears the marker. Checking only on load would end the new session at once.
- **"Can't reach the server"** is status 0, 502, 503 or 504. A sign-out counts as done only when the answer is Better Auth's `{ success: true }`, so a captive portal's HTML page doesn't count.
- **The order:**
  - the marker is written before anything is cleared;
  - if it can't be written, the sign-out stops and says so.
- **Retrying:** the pending sign-out is also sent on the `online` event while the app is open, not only on the next load or request.
- **Other tabs:**
  - a `storage` listener is new code;
  - a tab that sees the marker closes its rows and editor, cancels a load in flight, and goes to sign-in, so it can't keep databases open or write new copies.
- **The message** points to ending that one session from another device (PR 6b's list), not only "Sign out everywhere else".
- **The residual risk, stated fully:** until the device is online with the app, anyone using that browser profile online can use the cookie, by typing an `/api` address or clearing site storage. Decision 0098 says so.
- **Expiry: today's behaviour is worse than described.** If the session expires while the app is closed, the next load (401 → `signedOut(null)` with nothing kept) deletes every rows database, including changes waiting to upload. The fix:
  - a per-person flag in localStorage, "has unsent rows", kept by the existing watcher of the upload queue;
  - on a 401, the rows are kept only for the person last signed in (`recall()` before `forget()`) and only if that flag is set;
  - noticed live, `opened.unsent()` decides.
- **`Clear-Site-Data: "cache"`** goes on the sign-out answer and on account deletion. It is passed through as Better Auth's other headers are (`forward`, `after`). Attachments are `private, no-cache`, so they can sit in the HTTP cache, and this clears them.
- **`/sync`:** after answering, the hook rejects with no reason (a falsy one), which is what makes Hocuspocus skip its reply. Rejecting with an Error would become an unhandled rejection. Not 426: proxies drop `Upgrade` from non-101 answers, so it's 400 with the same text. Nothing depends on the old 200: Coolify's check is a TCP connect.
- **Names:**
  - one `imageName(name, type)` in kind.ts, used by uploads and imports;
  - the extension is the text after the last dot of a name with other text before it, so `.png` alone gets `.png.png`;
  - trailing dots and spaces are dropped first;
  - the stem is cut without splitting a surrogate pair;
  - `file` becomes `file.png`.

  The page's `file` block keeps the name the importer or browser gave, which is shown. The served name, which is what gets saved to disk, is the checked one. Decision 0098 says so.
- **The field table's test:**
  - compares columns, not just tables, with the sync config's aliases (`profile`, `comment_thread`, `comment`) followed;
  - compares the write allowlists in `upload/changes.ts` with the table's "write" cells;
  - rows for link viewers, MCP and AI, which come from server routes, are marked as written by hand and name the file they come from.

## As built

- **The note and its checks live in the API client** (`apps/web/src/workspace/api.ts`):
  - `signOut()` returns `"done"` or `"pending"`;
  - `signOutPending()` and `finishSignOut()` are what the workspace uses;
  - every request through `send` waits on one shared sign-out while a note is there.
- **The sign-out itself:**
  - It is sent without a body, as before.
  - It counts as done on `{ success: true }` or 401.
  - On 0, 502, 503, 504 or any other 200, the note is written.
  - On another error it throws, and the device is kept.
- **The workspace:**
  - `finishSignOut` sets "waiting" from that answer.
  - `signedOut(keep, ended)` does the clearing for a session that ended (`ended`), and only that person's copies.
  - `keptAfterEnd()` decides whose rows stay on a 401 at load.
  - A watcher keeps `fw1:unsent-rows` up to date from the upload queue.
  - The other-tab reload is the `reloadApp` prop, replaceable in tests.
- **Names:** `storedName(name, type)` in `apps/server/src/attachments/kind.ts`, used by uploads and imports.
- **`/sync`:** `onRequest` answers 400 and rejects with no reason.
- **`Clear-Site-Data`:** `CLEAR_CACHE` in `apps/server/src/accounts.ts`, sent by the sign-out forward and the account-deletion route.
- **security.md:**
  - "Who may read and change what, column by column", with `<!-- synced-columns -->` and `<!-- written-columns -->` tables;
  - `apps/server/src/upload/fields.test.ts` compares them with the sync config, `TABLES`, `PAGE_COLUMNS`, `LINK_COLUMNS` and the `only(op.data, [...])` lists in `databases.ts` and `comments.ts`;
  - "Input rules".
- **V5.2.2 stays Partly at Level 2**, accepted in the review: files that aren't images keep their names.
- **After the code review:**
  - `gatedFetch` in `api.ts` is the default fetch of the row uploader, member attachments and imports, so they wait on the same sign-out.
  - Before sending a note, the client checks when the current session began, and drops the note for a newer sign-in (`NEWER_SESSION_MARGIN_MS`, a minute, after correcting for the clock).
  - The waiting notice retries every 30 seconds (`SIGN_OUT_RETRY_MS`) and goes whenever the API says the sign-out was sent (`onSignOutSent`).
  - A session found ended while a note waits keeps nothing, unsent changes included.
  - The consent screen says the person signed out on this device, instead of the API's words.
  - Ending this browser's own session from the session list sends `Clear-Site-Data` too.
  - Names are cut at the first character that doesn't fit, never dropping one from the middle, and a cut ending in a dot or space drops it.
