# 0027: Page writes go through PowerSync's upload queue

- Status: accepted
- Date: 2026-12-08
- Evidence: `apps/web/src/rows/writes.ts`, `apps/web/src/rows/upload.ts`, `apps/web/src/workspace/Workspace.tsx`, `apps/web/e2e/writes.spec.ts` (M2 PR 10b)

## Context

Since PR 10a the web app reads its pages from PowerSync's device database but still writes them through M1's routes, so creating, renaming, trashing and restoring a page need the network. [m2-sync.md](../design/m2-sync.md) ("Writes", "The client connector") moves the writes to the device: each change is written locally and PowerSync's upload queue sends it to `POST /api/sync/upload`, which PR 8a built. This pull request does that for the four page actions the app has. Moving pages, icons and deleting from the trash arrive with the interfaces that use them, and guests' writes through `guest_page` with their view of the sidebar (PR 11).

## Decision

1. **Writes are local SQL with metadata.** Each page change sets `_metadata` to `{ opId, createdAt }` (the `page` table tracks metadata and ignores updates that change nothing else). A new page gets a random `p_` id and the next sort key among its siblings, trashed ones included, as the server would choose. Sort keys move from `apps/server` to `@workspace/schema/order` so both make them the same way. `created_by` stays empty on the device: PowerSync leaves null columns out of a PUT, and the server sets it. (Since [0134](0134-a-device-notes-who-made-a-page.md) the device notes the maker for itself, and the upload leaves it out.)
2. **The connector follows the plan's rules** (`upload.ts`). A 200 that names every change exactly once completes the transaction, and refused changes go to a "couldn't save" list. Network errors and 5xx are retried for as long as they last. A 401 asks `GET /api/account`, and only a 401 there signs the person out. Anything else is tried three times, then every change in it goes to the list and the transaction completes, so a poisoned transaction never blocks the queue. A change without an opId (a bug) goes to the list on its own, and the rest of its transaction is sent. A status the app doesn't know counts as a refusal.
3. **The "couldn't save" list is a local-only table** (`unsaved`, keyed by opId), in the user's own database, so it goes with their rows at sign-out and a retried refusal is listed once. It shows what each change was and why it was refused, in words, and each entry can be dismissed. A refused change isn't undone on the device: the server's state replaces it at the next sync.
4. **A new page opens its text once its creation has reached the server.** Until then apps/sync doesn't know the page. The app reads PowerSync's own queue table, `ps_crud`, for queued page PUTs, and shows the title (editable) with a "Saving the new page" note in place of the editor.
5. **Sign-out asks when changes are waiting** ("Signing out deletes them"). A session that ends without the person signing out keeps their rows database, and so their queue: its owner is kept in localStorage (`fw1:keep-rows`) and spared by each load's sweep until someone signs in. If it's the same person, the queue drains; if not, the sweep deletes it.
6. **The sidebar hides pages under a trashed page.** Trashing on the device marks only the page itself, and the server's trash of its subpages arrives later, so the page list leaves out the subtree of a trashed page.
7. **`@powersync/node` 1.3.1 (Apache-2.0) is a development dependency of `apps/web`**, already in `spikes/row-sync` (decision 0017). The write and upload tests run on PowerSync's real queue over `node:sqlite`, built from the same schema definition as the app's (`appSchema`), and a test checks the two schemas serialise identically.
8. **End-to-end tests close their browser contexts after each test** (`closeContexts`). Contexts left open kept their pages syncing and uploading in the background. With uploads that load made WebKit's tests time out locally, and the full run took 8 minutes; it now takes about one. The sign-in helper also retries its first step until the code field shows, since under load WebKit could submit the form before React had the typed address.

## Consequences

- Creating, renaming, trashing and restoring pages work offline. A page made offline can be renamed at once; its text opens when the device is back online.
- `ps_crud` is PowerSync's internal table. Its row format (`{ op, type, id, data, metadata }` as JSON) is checked by `writes.test.ts` on the real library, so an upgrade that changes it fails a test.
- A person whose session expired leaves their rows database on the device until someone signs in. That is the plan's choice ("local data stays until the person signs in again"), and it is the same data the device already held.
- M1's page and member routes have no client left in the web app. They go from apps/server in PR 13.
- The four tests marked fixme on Linux CI WebKit (decision 0026) may have been slowed by the same leaked contexts. They stay marked until a CI run shows them passing.
