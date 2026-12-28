# 0177: Allowing AI on Private pages can be taken back

- Status: accepted
- Date: 2026-12-28
- Evidence: `apps/web/src/ai/PrivateAi.test.tsx`, `apps/web/src/workspace/Workspace.ai.test.tsx`, `apps/web/e2e/chat.spec.ts`

## Context

Where a workspace uses its own AI key or service, its admins could read what is sent, so each person is asked before AI uses their Private pages ([decision 0079](0079-ai-settings-metering-endpoints.md)). Chat and Ask AI offer a button to allow it. The server could take that back, but nothing in the app did.

## Decision

**Settings' AI screen has a switch for it, for every member.** The screen was for owners and admins only. A member now sees where requests go and their own choice there, and nothing of the workspace's settings. Owners and admins have the same switch under the workspace's settings. Guests still have no AI.

**It is shown wherever the person is asked**, also while AI is switched off, so the choice can be taken back then too. With managed AI nobody is asked, so there is no switch.

**What the switch shows is what the server last said, of this workspace.** After a change it asks again, also when the change failed, as it may have been saved though the answer was lost.

**The buttons that allow it say where to take it back.**

## Consequences

- Taking it back stops chat and Ask AI from opening Private pages at once, also within an answer being written. That answer still ends: what it had read already goes with its later steps, and an Ask AI answer that has started finishes.
- What was sent stays sent, and a chat that is open sends its earlier messages again with the next question. The screen says so.
- A card in chat for a Private page can't be applied after it is taken back. It says the page doesn't exist or can't be changed.
- The choice outlasts a change of where AI runs: allowed under one key, it holds for the next address the admins choose, as before.
- Tools a person connected themselves aren't affected: those act as the person, and are removed under Connected AI tools.
