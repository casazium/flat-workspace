# 0149: A page asked for is a new page, written in full, and a broken call is asked for again

- Status: accepted
- Date: 2026-12-24
- Follows: [0082](0082-chat.md), [0132](0132-chat-rename-and-written-calls.md) and [0142](0142-where-chat-puts-things.md)
- Evidence: "a new page with only one short line" and "a tool call that couldn't be read" in `apps/server/src/ai/chat.test.ts`; "a call that can't be read" in `packages/ai/src/tools.test.ts`

## What went wrong

On staging, with `gpt-oss:20b`:

- "add a page about lighthouses" offered a page saying "This page will contain information about lighthouses.";
- "write a page about lighthouses: their history, …", in a conversation that had gone on, offered the text for the open page;
- now and then, "The endpoint couldn't be reached" or "the answer couldn't be finished". The endpoint was fine. The model had written a long page into its call with a quote or a comma wrong, so the call wasn't JSON, and Ollama ended the stream with an error.

## Decision

1. **The instructions** say that a request for a page means `create_page`, whichever page is open, with the whole page written in that call. The tools' own descriptions ask for text written out, not a note of what it will hold.
2. **A new page with only one short line is asked for in full, once in an answer.** Short is under 150 characters, on one line. The same call made again is offered as it is. It goes with the question already asked about a page with no text (0142): an answer is asked one or the other.
   - Not when the person's message holds that line: they gave it.
   - Not for a Private page. Asked about, it might come back where others see it. Nor for a page beside one that was refused or asked about.
   - By length, not by its words, so it holds in any language. A page meant to be one line costs one more round.
3. **A call that isn't JSON is asked for again, once in an answer,** as one written as text is (0132). The provider ends the turn with the stop `garbled`. Its words are dropped, since the model says them again. A second one ends the answer, saying nothing was changed, or that what was proposed can still be applied.
   - Ollama gives no code for it, so it is told by the start of its message, "error parsing tool call". If Ollama changes those words, it is a failed answer again, as before.
   - It ends a call cut off at the reply limit with the same words. One of over 8,000 characters that just stops is taken for that, and told as the limit.
   - **A broken call may have asked for a Private page.** Unless what came of it says otherwise, a page made again without saying Private isn't offered where others see it, as after any refusal ([0140](0140-fields-left-out.md)).
   - The message holds the page's text, and isn't logged.

## Measured

SCORES

## Known limits

- Text added to a page can still be a note of what will go there. It isn't asked about: a line is often what the person wanted.
- The model still chooses between the open page and the top of the workspace for a new page (0142).
