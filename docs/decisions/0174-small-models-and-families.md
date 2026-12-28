# 0174: Pages inside a page, from a small model

- Status: accepted
- Date: 2026-12-28
- Evidence: `apps/server/src/ai/chat-databases.test.ts`, `apps/web/src/ai/ChatPanel.test.tsx`, `apps/web/src/ai/answer.test.tsx`

## Context

Chat can propose a page and the pages inside it in one answer ([decision 0173](0173-chat-that-finishes.md)). On staging, asked for a page with three inside it, it proposed the first two only, and asked to be let into Private pages, which nobody had mentioned. The same request to the same kind of model on one computer showed four slips:

- it put each page inside the last one, rather than beside it;
- it miscopied a card's long id, and the page was refused;
- it proposed again what it already had, or stopped early;
- by staging's sign, it said `private: true` of one page for no reason. Every page after it was then kept back, by the rule that what was meant for Private isn't offered to others.

## Decision

**A new page's card has a short id for the model:** `pr_1` for the first of an answer, then `pr_2`. The card itself keeps its long one. A page inside another comes back with its own title for a name and the outer page's id for the next one, so the id at hand is the one the next page needs. The long id and the title still work as a parent.

**A page proposed again with the same words is refused,** when an earlier round proposed it in that place. The model reads which pages it has, and to go on with what is missing. One with other words is a second card, as before, and so are two in the same round.

**Short ids are taken out of an earlier answer's words** before the model reads them again: the next answer's pages have the same ones.

**A stray `private: true` doesn't hold back the rest.** Inside a proposed page that others will see, it is left out, since the page can't be Private there. Apart from one, the model is asked once; said again, it is believed. This holds only when all of these are true; otherwise Private is kept as before:

- the answer has proposed a page others will see, and nothing in it is being kept for Private;
- no other page or database in the same calls is meant for Private;
- the text can't come from a Private page: this AI wasn't let into Private at any time in this answer, and it is the first answer of the conversation;
- nothing the person wrote may ask for something to be kept from others. That is judged by words, in English only, and many ordinary words count as doubt ("me", "only", "team").

**The person is told as well,** since no list of words is complete. The page's card says that chat called it Private but others will see it, and so does the card whose **Apply all** would make it.

**A link to a page that is only proposed isn't drawn as one.** Its words stay, and a short id isn't shown where the answer has that many new pages.

**The buttons of a card in chat keep their words on one line,** and the longer choice of place moves below them.

## Consequences

- Nothing here lets a page be made without the person pressing Apply, and each card says where it goes.
- A small model can still stop early or lose its way. The person sees which cards there are, and can ask for the rest.
- In other languages, and from the second question of a conversation on, a stray `private: true` still keeps the rest back.
