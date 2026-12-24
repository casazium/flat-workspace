# 0145: "This page" is the open one, and a card says when a change is for another

- Status: accepted
- Date: 2026-12-24
- Follows: [0082](0082-chat.md), [0138](0138-chat-knows-what-it-proposed.md) and [0142](0142-where-chat-puts-things.md)
- Evidence: "the open page in a conversation that has gone on" in `packages/ai/src/tools.test.ts`; "the id of what was made" in `packages/ai/src/earlier.test.ts`; "when the open page is explained" in `apps/server/src/ai/chat.test.ts`; "a change for a page that wasn't open" in `apps/web/src/ai/ChatPanel.test.tsx`; "a change for a page that isn't open" in `apps/web/e2e/chat.spec.ts`

## What went wrong

On staging, with `gpt-oss:20b`, a person made a page in chat, went on with another page open, and asked to "make this page shorter". Chat offered to shorten the page it had just made, and the person applied it. The app had told the model the open page's id. The card named the page it would change, in its heading only.

## Decision

A card that changes a page or a row says **"Check the page: this is for “…”, not the page you had open when you asked."** above the change, and Apply is described by it for a screen reader.

- **It is worked out in the app from the card and the open page,** not from the model's words, so it holds for any model.
- **It goes by the page open when the question was asked,** also a Private one whose id wasn't sent. Opening another page since doesn't change it.
- **A new page** goes by the page it is put under.
- **It isn't said** where no page was open, for a new page at the top, for a row of the open database, or where the person's message names the page or the row, or the database a new row goes in. Fewer titles count as named than the server finds (0142): one word needs its capitals, and none counts beside another capitalised word, which is likely a longer title. When in doubt it is said: a warning too many costs a glance.
- **A button that asks again** ("Ask for it as a change", "Ask again") sends the page of the question its answer was for, whatever is open by then, and the warning goes by that question's words. A Private page's id is sent only once that is allowed.

Known limits: "now make it shorter still", after a page was named, warns each time. A page with the same title as the open one, once named, isn't warned of; nor is another row of the open database, whose name the card's heading gives. If a button's request never reaches the server, its words go to the message box, and sent from there they go with the page open then.

**The model is told more, in a conversation that has gone on:**

- after the open page's id, that "this page" and "here" mean that one;
- with a page or row it proposed and the person applied, its id. Without it the model had to search for "the page you just made".

A first question is sent as before, so what was measured for 0142 stands for it.

## Measured

`qwen3:30b` through the real server and page service, four tries each, after chat had made a page and another was open. It showed the fault as `gpt-oss:20b` had; `llama3.1:8b` can't shorten a page at all. Counted right only if finished within chat's three minutes:

| Asked | Before | With the note | With the note and the id |
|---|---|---|---|
| "Make this page shorter", another page open | 0 of 4 | 4 of 4 | 4 of 4 |
| "Make this page shorter", the new page open | 4 of 4 | 4 of 4 | 4 of 4 |
| "Make the page you just made shorter", another open | 1 of 4 | 0 of 6 | 4 of 4 |

It wasn't measured with `gpt-oss:20b`.

## Alternatives considered

- **Refusing a change to a page that isn't open.** "Add a line to the Vacation policy page" is a good request.
- **Finding "this page" in the message.** It would need every language's words for it.
- **Asking again before Apply.** The card is that question; a second one is soon pressed without reading.
