# 0121: Changes not yet uploaded wait for the person who made them

- Status: accepted
- Date: 2026-12-21
- Evidence: `apps/web/src/offline/local.ts` (`markRowsUnsent`, `unsentRows`, `sparedRows`, `finishDiscards`), `apps/web/src/rows/browser.ts` (`sweepRows`), `apps/web/src/rows/token.ts`, `apps/web/src/rows/store.ts` (`ownTokens`), `apps/web/src/workspace/api.ts` (`syncToken`), `apps/web/src/rows/upload.ts` (`CHANGES_BY`), `apps/web/src/workspace/Workspace.tsx`, `apps/server/src/app.ts` (`/api/sync/upload`), and their tests; end to end in `apps/web/e2e/writes.spec.ts`
- Changes: [0071](0071-unsent-text.md) and [0098](0098-signing-out-offline.md), which deleted another person's waiting changes at the next sign-in

## Context

When a session ended with changes still waiting to upload, the device kept that person's rows until they signed in again. But if someone else signed in on the same browser first, those rows were deleted with the changes: comments, names, cells and new pages. Nobody was told. Text on pages was already spared for 30 days.

## Decision

- **Each person has a note of their own.** While their rows hold changes to upload, `localStorage` says so, with when they were last seen waiting. It's written at most once a day, and cleared once everything is sent.
- **A sign-in, a sign-out or a session that ends spares the rows of everyone noted in the past 30 days,** whoever it is for. The server refuses changes older than that, so keeping them longer would help nobody. A note counts for a day more, since it can be a day behind the last change. Everything else of other people's is deleted as before.
- **Signing out still asks, then deletes,** at the beta terms too. It clears that person's note and nobody else's. So does finding the person in no workspace.
- **A sign-out or account deletion cut short is finished at the next load.** The choice is noted before the server is asked, and the note is taken back if the server refuses. Otherwise an app that died before clearing the device would look like a session that ended by itself, and keep what the person chose to delete.
- **Notes from earlier versions are read once** (`fw1:keep-rows`, `fw1:unsent-rows`), so the update itself loses nothing once every tab has it. A tab still running an earlier version deletes and sends as that version did.
- **Changes are only sent from the account that made them.** The browser has one session, shared by its tabs, so:
  - an upload names whose changes it carries (`x-changes-by`), and the server answers 401 and applies nothing when that isn't who the session belongs to. The changes stay in the queue;
  - a person's rows and open pages take no sync token made for someone else;
  - a tab still showing one person loads again when it learns, from another tab, a refused upload or a token, that someone else is signed in.
- **The name travels in a header,** not the body: a server from before this ignores a header, but would refuse an unknown field, and changes refused three times leave the queue. An app from before this sends no header and is served as before.

## Consequences

- **More stays on a shared browser:** the whole rows database of someone whose changes wait, for up to 30 days, not only the changes. It can't be opened from the app without signing in as them, but like anything on the device, someone who controls the browser profile could read it. Signing out is still what clears a shared computer.
- **Whoever signs in next isn't told** that someone else's changes are waiting.
- **After 30 days** they're deleted at the next load.
- **If the browser blocks storage or it's full,** no note can be kept, and another person's sign-in deletes the rows as before.
