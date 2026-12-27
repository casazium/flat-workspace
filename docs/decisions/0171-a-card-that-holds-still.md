# 0171: Chat holds still while it's pressed

- Status: accepted
- Date: 2026-12-27
- Evidence: `apps/web/src/ai/ChatPanel.tsx` and its tests; "a card holds still while Apply is pressed" in `apps/web/e2e/chat.spec.ts`
- Changes: [0165](0165-a-list-that-holds-still.md), which did this for the page list and menus

## Context

A press on **Apply** was lost once in a browser test. A proposal's card stands under the answer's words, and can be applied while the answer is still being written. Each line of words that came moved the card down, unless the panel was full and followed the end; then an earlier answer's card was scrolled up. When that happened during a press, the release landed beside the button, and the browser made no click. With words coming slowly, a held press lost its click in every browser tried.

## Decision

**What the conversation shows stays as it is while something in it is pressed,** until the click has been answered: `useStill`, as for the page list. Words, cards, the end of the answer and its errors wait, and so does the scroll to the newest line. The answer itself goes on, and all of it is there after the release.

This is for everything in the conversation, not only Apply: Discard, "Make it a new page instead", the pages read and links are missed the same way.

**The second click of a double one does nothing on a card.** One that came during the first is drawn right after it, and in a full panel its Apply stands just where the first card's was.

Not chosen: holding Apply back until the answer is finished, as is done for a new title, which makes people wait; and the card above the words, which would leave out the scroll.

## Consequences

- Words pause while someone holds a press on the conversation, as when selecting text with a mouse.
- What comes between aiming and pressing still moves the button. After a line of words, the press lands on text or beside it. After another card in a full panel, it can land on that card's Apply, as before; a new title is held back for this reason ([0133](0133-chat-corrects-a-title.md)).
