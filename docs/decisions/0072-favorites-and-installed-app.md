# 0072: Favorites, and the app installed on a device

- Status: accepted
- Date: 2026-12-12
- Evidence: `packages/db/migrations/0026_favorites.sql`; `apps/server/src/upload/favorites.ts`; `apps/web/src/rows/favorites.ts`; `apps/web/src/install/`; `apps/web/src/offline/sw.ts`, `precache.ts`; `apps/web/src/workspace/Favorites.tsx`, `DevicePanel.tsx`; `apps/web/e2e/favorites.spec.ts`, `installed.spec.ts`; `deploy/staging/Caddyfile`
- Plan: [M1b](../design/m1b-workspace.md), PR 1 of 5

## Context

People wanted the pages they use most at hand, and the workspace as an app. An installed app is left open for days, which raised two questions the app had no answer to: how an open tab learns of a new version, and what happens to its files when one arrives. Until now a new service worker deleted the version before's files at once, so a tab still running it could fail the next time it asked for one.

## Decision: favorites

- **One row per person and page,** `app.favorite`, whose id is both. Starring twice, or on two devices, leaves one. They reach the person's own devices and nobody else's.
- **A star goes with access,** in the same transaction, through the database triggers M5 wrote for notifications. Trashing a page only hides it.
- **Removing a star always works,** even for a page just lost. Adding one needs read access, is refused the same way for a page that is hidden and one that doesn't exist, and stops at 100 in a workspace.
- **Moving is one step up or down, worked out in the database's order** and not the screen's, so two quick presses move two places. Two favorites starred on different devices can have the same sort key; the first move between them writes all the keys again.
- **The star shows only when the server says it takes favorites** (`features` in the account answer, remembered for offline). An older server refuses an upload naming a table it doesn't know, with everything else in it.

## Decision: the installed app

- **No new dependency.** The manifest, its tags and the icons are written by our own build step, which draws the icons in code. `vite-plugin-pwa` was turned down in [decision 0016](0016-offline-app-shell.md) for what it brings, and that hasn't changed.
- **The name is "Workspace" and the icon a neutral mark** until the trademark search is done.
- **A read-only link gets a page of its own,** `link.html`: the same page without the manifest, icons or version. A visitor is never offered the app.
- **The version is a hash of what the files hold,** the page and the worker included. It was a hash of their names, so a changed icon wouldn't have been a new version.
- **A new version's worker takes over at once, and keeps the files of versions still open.** It asks each tab which version it runs, and deletes only the files of versions nobody runs. If any tab doesn't answer (asleep, or from before this change), it deletes nothing and tries again later. While another version is arriving it deletes nothing either.
- **The page is always checked with the server,** on Back too, where a browser would show its own copy. That copy can be of a version whose files are gone.
- **The notice compares versions, not workers.** It shows when the worker that took over has another version than the page. A first visit, and a page newer than the worker it opened under, are therefore no news.
- **It never reloads by itself.** It waits in a corner, over the page, so nothing moves under the person. Reload waits up to 3 seconds for a title or cell being written in to be saved. It looks for a version when the app comes to the front (at most once a minute) and every hour.
- **Installing:** an Install button where the browser offers one. On iPhone and iPad a note says how, until it's dismissed. It says that the Home Screen app's storage is apart from Safari's.
- **Keeping storage** is asked for when someone is signed in to the installed app, or from the "This device" screen, which says what the browser answered, how much is kept, and what waits to be sent.
- **The web server** answers 404 for a missing file under `/assets/`, where it answered with the app's page, and has browsers check the page each time (`no-cache`).

## Consequences

- **PowerSync is deployed together with the server,** since its sync config has a new query. Measured on PowerSync 1.29.1: any change to that config renames every bucket, so **each device downloads all its rows again, once,** the next time it connects. Page text and kept images aren't part of that. Until it's done the device goes on showing the rows it has.
- **The first visit after this release may still show the old page.** The web server didn't say how long a page may be kept, so browsers went by its age. One reload opens the new version.
- One tab that can't say which version it runs, such as one asleep or from before this release, keeps every version's files, about 5 MB for each release, until it wakes, closes or is reloaded.
- **Going back to a build from before this one** shows no notice, and its worker deletes the newer version's files at once, as it always did. Open tabs then need a reload.
- An icon already on a Home Screen may stay the old one after it changes. That is up to the phone.
- **Not checked here: a real iPhone.** The Home Screen, its storage, signing in with Google there, and whether iOS keeps the storage after 8 days without a visit are checks by hand ([the demo](../demos/m1b-app-and-favorites.md#on-a-real-iphone)). Playwright's WebKit runs no service workers, so the new-version test runs in Chromium only.
- What has its own Save or Send button and hasn't been saved, such as a comment, a formula or a property's name, is lost on Reload, as with any reload. So is a file still uploading.
