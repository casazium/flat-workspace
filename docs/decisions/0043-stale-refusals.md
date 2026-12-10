# 0043: Refusals a reopened page didn't earn

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/web/e2e/offline.spec.ts` (M2 PR 14c), and the editor's log while it ran: a guest whose access went from edit to view while offline reconnects; their edits are refused (4422) and the page reopens, empty, at view level; within milliseconds that new connection is refused too. `apps/sync/src/server.ts` (the gate refuses a view-only connection's update unless the page already holds it); `apps/web/src/workspace/PageEditor.tsx`.

## Context

A tab's pages share one socket to `apps/sync`, and a page's messages are addressed by its id. When the server refuses an edit, the editor drops its copy and reopens the page from the server's body, offering back the text it had (design 1.5, step 8b). A second refusal within a minute stops the page with "The server refused an edit again. Reload the page to continue.", so a page the server keeps refusing doesn't loop.

When the refused edits were several messages, those still in flight reach the server after the page has reopened under the same id. The server applies them to the new connection, which is now view only, and refuses them there. The new connection had sent nothing of its own, but the editor took it for a second refusal:

1. it stopped the page at "refused again", instead of showing it read-only;
2. it made a second offer of the new, empty document's text, which replaced the first in the notice. The person was offered an empty file, and the text they had written was gone.

A guest dropped from edit to view while offline met both every time.

## Decision

1. **A refusal of a page the device hasn't changed since it opened reconnects quietly.** A Yjs document records which client made each change, so a reopened page whose document holds no change of its own can't be what the server refused. The editor reconnects the same document, keeping its local copy, offering nothing and not counting it toward "refused again". After three such reconnects (`MAX_STALE_REFUSALS`) a refusal is handled like any other, so a page the server really refuses, such as a copy saved in an earlier session, can't loop and its text is still offered.
   - Only the gate's refusal (4422) is treated this way. "Too large" is about the page's size, so it is always real.
2. **Only text is offered back.** A refusal or a change of access whose document holds no text offers nothing, so it can't replace an offer already in the notice.

## Alternatives

- **Fix it in the protocol**, so a closed session's late messages never reach a new one, for instance with a session number in each message. That is cleaner at the source, but it changes the client and server together, and the editor would still need rule 2.
- **Wait before reopening.** It would make the race rarer, not impossible.

## Consequences

- The guest keeps the page open, read-only, with their text offered back once. `offline.spec.ts` checks this end to end in Chromium and WebKit, and `PageEditor.access.test.tsx` checks the rules, including the limit of three.
- A device that reopens a page holding another session's unsaved copy, which the server then refuses, reconnects up to three times before offering that text back.
