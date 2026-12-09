# 0041: Other people's page copies deleted on sign-in, unless they hold unsaved edits

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/web/src/offline/local.ts` (`sweepOthers`, `purgeCopies`, `markUnsent`), `apps/web/src/workspace/PageEditor.tsx`, `apps/web/src/workspace/Workspace.tsx`

## Context

Page bodies are kept on the device in IndexedDB, one copy per user and page. Signing out deletes the person's copies, but a session that ends without a sign-out leaves them, and M1's copies were named by M1 member ids that no account has (docs/design/m2-sync.md, "Cutover from M1"). The plan: on sign-in, delete copies belonging to other users, sparing a previous user's unsent edits. Nothing recorded which copies held unsent edits: a connection knows only while its page is open.

## Decision

1. **The editor marks its stored copy while it holds edits the server hasn't saved.**
   - It sets a mark when the page's body changes while the connection isn't saved: a local edit, or one made while not connected. A change from the server leaves the page saved and marks nothing.
   - The mark is cleared once the server has saved everything, and whenever the copy is deleted (refused, access gone, failed validation).
   - The mark is `fw1:unsent:<copy name>` in localStorage, holding the time of the first unsaved edit, so it costs one write per copy, not one per keystroke.
   - A page with no stored copy marks nothing.
2. **On every sign-in the server confirms, the device deletes every other person's copies, M1's included,** except marked ones.
   - A marked copy is spared for 30 days from its first unsaved edit (`SPARE_UNSENT_DAYS`), long enough for its owner to sign in again and send the edits.
   - Older or unreadable marks are dropped and spare nothing, so another person's text doesn't stay on a shared device for good.
   - Opening offline, or signed out, deletes nothing: the server hasn't said who this is.
3. **Every deletion of copies removes their marks too** (`purgeCopies`): sign-out, reconciliation, a removed person, an old schema.

## Consequences

- The first sign-in after the move from M1 clears M1's copies, which never carry a mark. Partners who opened the app online before the move lose nothing.
- Signing out still deletes the person's own copies, marked or not, as before.
- Another person's spared copy is readable by anyone with access to the browser's storage for up to 30 days. That was already true of every copy before this change, without a limit.
