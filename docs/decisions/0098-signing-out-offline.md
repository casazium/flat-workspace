# 0098: Signing out offline, what a session that ends leaves, and the names images are kept under

- Status: accepted
- Date: 2026-12-17
- Evidence: `apps/web/src/workspace/api.ts` (the pending sign-out), `apps/web/src/workspace/Workspace.tsx` (`finishSignOut`, `signedOut`), `apps/web/src/offline/local.ts` (`markRowsUnsent`, `unsentRows`; [0121](0121-changes-wait-for-their-owner.md) gave each person a note of their own); tests `api.test.ts` ("signing out offline" suites), `Workspace.signout.test.tsx`, `Workspace.writes.test.tsx`, `snapshot.test.ts`. `apps/server/src/accounts.ts` (`CLEAR_CACHE`), `apps/server/src/app.ts`, `apps/server/src/deletion/route.ts`; `apps/server/src/attachments/kind.ts` (`storedName`); `apps/sync/src/server.ts` (`onRequest`); `apps/server/src/upload/fields.test.ts`
- Plan: [M7 PR 6d](../design/m7-6d-offline-and-inputs.md), from [the security review](../security-review.md): V14.3.1, V5.2.2, V4.1.1, V2.1.1 and V8.1.2. The user chose, on 2026-12-17, to clear the device at once and tell the server later, and to keep only unsent work when a session ends.

## Context

- **Signing out offline did nothing.** If the server couldn't be reached, sign-out showed an error before clearing anything, so the person's rows, page copies, recent pages and kept files stayed on the device, still signed in.
- **The cookie can't be cleared from the app.** The session cookie is `HttpOnly`, so neither the page nor the service worker can delete it. Only the server can end the session.
- **A session that ended deleted the wrong things.** It kept everything of the person's when noticed while the app was open. When the app was closed it deleted every rows database, including changes that hadn't been sent.

## Decision

**Signing out clears the device whether or not the server answers, and the server is told at the first chance.**

- **The note.** When the sign-out request finds the server unreachable, the API client writes a note to `localStorage` (`fw1:signout-pending`: the time, nothing about who) before anything is cleared.
  - **Unreachable** means status 0, or 502, 503 or 504 from the proxy in front. A 200 that isn't Better Auth's `{ success: true }`, such as a captive portal's page, counts too.
  - **If the note can't be written,** the sign-out stops and says so. The device is kept, as before, since nothing could finish the sign-out later.
  - **Then the device is cleared** as for any sign-out. Changes not yet uploaded are asked about first, as before.
- **Nothing uses the session while the note is there.** Every request through the API client sends the sign-out first, one at a time.
  - **If it can't be sent,** the request is refused as signed out (401, `SIGN_OUT_PENDING`), and a sign-in request as unreachable.
  - **This covers every route,** because it's in the client, not one screen: the workspace, the OAuth consent screen and invites.
  - **Other requests that carry the cookie** (row uploads, files, imports) go through `gatedFetch`, which waits on the same sign-out and, while it can't be sent, fails as if offline, so queued changes stay queued. A tab that hasn't reloaded yet, or that wakes from being frozen, sends nothing with the old session.
- **The server is told:**
  - on the next request;
  - when the browser says it's online, and every 30 seconds while the sign-in screen says it's waiting (the server may have been down, with the device online);
  - before any sign-in, so a new session is never ended by an old note.
- **A newer sign-in is left alone.** Another tab may finish a sign-in (Google's return is a page load, so it passes no check) before the note is sent. Before sending it, the client asks `/api/account/sessions` when the current session began. If that is more than a minute after the note, moved by the difference between this device's clock and the server's `Date`, the note is dropped instead. When unsure (no answer it can read, or a start within the minute), the session ends: the cost is signing in again.
- **Other workspace tabs** load again when they see the note, so none keeps the cleared data open or writes to it. An invite or consent tab doesn't reload, but every request it makes waits on the note, and the consent screen says the person signed out on this device.
- **The sign-in screen says what happened** while the note is there. It also says how to end the session from another device: Where you're signed in, from PR 6b.
- **Signing out, ending this browser's own session under Where you're signed in, and deleting the account send `Clear-Site-Data: "cache"`,** so the browser's HTTP cache of what the server sent goes too. Files are `private, no-cache`, so the browser may have kept them.
  - **Not `"storage"`:** it would delete the service worker and other tabs' databases while they're open.
  - **Not `"cookies"`:** it reaches every site on the registrable domain. Better Auth's own `Set-Cookie` ends the session cookie.
  - **The offline case:** a sign-out made offline gets the header when the note is finally sent.

**What this can't help.** Until the note reaches the server, the session is valid there. Someone who has the device and the browser profile, and goes online, could use the cookie outside the app: by typing an `/api` address, or by clearing the site's storage and loading the app. This is the same exposure as a device left signed in, with the data already gone from it. The person can end that session from another device.

**Not done:** Background Sync, to send the note with the app closed. It is only in Chromium, and it would not close the window above.

**A session that ends without a sign-out keeps only unsent work.** This applies when the 7 days run out, or the session is ended from elsewhere.
- **Rows:**
  - **Noticed while open,** the person's rows stay only if their upload queue holds changes. If the queue can't be counted, they stay.
  - **Noticed on opening:** while the app is open, the device notes whose rows hold changes (`fw1:unsent-rows`, written only when it changes). On opening, the rows of the person last signed in stay only if that note names them.
- **Their page copies** go, except those holding unsaved edits, which were already kept.
- **Their recent pages and kept files** go.
- **Other people's copies** are left to the next sign-in's sweep, as before.

**An image is kept under a name ending in its type's extension.** Images are served inline under their stored name, so whoever saves one gets a file that opens as its name says: a PNG named `x.html` would open as a web page.
- **The rule:**
  - an upload or imported file whose bytes make it an image keeps its name only if its extension matches;
  - otherwise the extension is added (`x.html.png`, `photo.png`), cut to fit 255 characters;
  - matches ignore case;
  - JPEG takes `jpg`, `jpeg`, `jpe` and `jfif`.
- **Names:**
  - dots and spaces at the end are dropped;
  - a name that is only an extension (`.png`) has none.
- **What it doesn't change:**
  - **Other files** keep their names: they're only ever downloaded, as `application/octet-stream` with `Content-Disposition: attachment`.
  - **Files already stored** keep their names.
  - **A page's file block** shows the name it was given; the checked name is what's served and saved.

**A plain request to apps/sync gets our own answer:** 400, `text/plain; charset=utf-8`, `no-store` and `nosniff`, instead of Hocuspocus's "Welcome to Hocuspocus!".
- It isn't 426, because proxies drop `Upgrade` from answers that aren't 101.
- The hook rejects with no reason after answering, which is how Hocuspocus 4.9 knows not to answer again; a reason would be thrown from its request handler.
- Nothing depended on the old 200: Coolify checks the port.

**The rules for inputs, and who may read and change each column, are written down** in [security.md](../security.md). A test holds the column tables to the sync rules and the upload endpoint.

## Consequences

- **The person sees a different sign-out.** Offline, they see the sign-in screen with an explanation instead of an error, and their data is gone from the device.
- **A device that was offline when someone signed out** sends one request when it's next online. Nothing else uses the session first.
- **Less stays on a device after a session ends by itself.** Signing in again re-syncs what was deleted.
- **Image names may grow an extension.** Links and pages refer to files by id, so nothing breaks.
