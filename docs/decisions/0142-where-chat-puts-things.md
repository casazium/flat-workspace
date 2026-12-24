# 0142: Chat is told which pages a message names, and a card can change where its text goes

- Status: accepted
- Date: 2026-12-24
- Follows: [0082](0082-chat.md), [0133](0133-chat-corrects-a-title.md) and [0140](0140-fields-left-out.md)
- Evidence: "pages a message names" in `apps/server/src/agent/tools.test.ts`; "where chat puts pages and text" in `apps/server/src/ai/chat.test.ts`; "text made a new page instead" and "a new page put at the top instead" in `apps/web/src/ai/ChatPanel.test.tsx`

## What went wrong

Asked to "add a page describing what LLMs are", chat with a small model offered to add the text to the open page, and named a page that didn't exist. Thirty-four everyday requests, tried three times each with `llama3.1:8b`, showed more of it: text for a page the message named was offered for the open one, and new pages came with no text.

## Decision

1. **The server finds the pages a message names.** The titles of pages, databases and rows are looked for in the person's own last message, as whole words. The model is told each one's id beside the message, in the person's words, not the page's title. At most five are told, the longest titles first, and at most two of one title.
   - Only pages the person may read are looked through, and their Private pages only where this AI may read them.
   - A title of one word counts only as it is written, capitals and all, so "add notes" doesn't mean a page called "Notes". One that starts a sentence has its capital anyway: "Plan a party" does name a page called "Plan".
2. **A new page with no text is asked about once in an answer.** Made again the same way, it is proposed empty. One that would have been Private is guarded meanwhile as a refused one is (0140), so it can't come back where others see it.
3. **A database takes no text.** Its page shows rows, so the text would be seen by nobody. This holds for connected apps too.
4. **The card can change where its text goes, before Apply:**
   - text for the end of a page can be made a new page instead;
   - a new page under another can go to the top instead;
   - both can be switched back, and what was for a Private page stays Private. Apply checks again: if the page has become Private since the card was made, the text isn't put where others see it.

## Measured

`llama3.1:8b` through the real server and page service, three tries of each of the 34 requests:

| | Before | After |
|---|---|---|
| All requests | 44 of 102 | 54 of 102 |
| "Add … to the Vacation policy page", another page open | 0 of 3 | 3 of 3 |
| "Add a page … under the Launch plan page" | 0 of 3 | 3 of 3 |
| "Add a page under this one …" | 0 of 3 | 3 of 3 |
| "Add a page describing what LLMs are" | 0 of 3 | 0 of 3 |

These are of the final code; measured before the independent review's fixes, it scored 54 too, with the same result in every row here. Two earlier versions of the same change scored 56 and 51, so a few points either way is luck. The two requests that name a page passed every time in all four. New pages with no text, in a set of 42 requests for pages, went from 16 of 35 cards to none of 31.

For the last row the card now offers "Make it a new page instead".

## Tried and dropped

- **Asking the model whether it meant the open page as the parent.** It cut pages put there unasked from 15 to 5 of 35, but pages asked for there fell from 7 of 7 to 4 of 7.
- **Asking whether text for the open page was meant for it.** The model gave up on text that was right: requests to add to the open page went from all to almost none.
- **Telling it what its card does, so it could correct itself.** The full set scored lower (53 of 102 against 56).
- **Longer instructions.** The full set scored lower (39 of 102 against 44).

## Not done

- A small model still often offers text for the open page when a new page was asked for. The card says which, and one press changes it.
- Text made a new page instead is read again as a new page's: an image from the web in it becomes a link, though the card shows the image.
- Changing text in place, marking tasks done and saying what chat can't do are as they were.
