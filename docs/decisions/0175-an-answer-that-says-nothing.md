# 0175: An answer that says nothing

- Status: accepted
- Date: 2026-12-28
- Evidence: `packages/ai/src/blank.test.ts`, `packages/ai/src/standin.test.ts`, `apps/server/src/ai/chat.test.ts`, `apps/web/e2e/chat.spec.ts`

## Context

A small model that searches a few times sometimes ends its answer without a word, or with only a tool's input, `{"query":"Refund"}`. The person saw nothing at all, or that. In a comparison of two models, half of what `gpt-oss:20b` got wrong ended this way, once with half of the pages it was asked for.

## Decision

**The model is told once.** An answer without words, or that is only the input of a tool, is taken back. The model is told to finish: go on with what is missing, or say what it found, or that it found nothing. What it already proposed stays, and the same call made again isn't a second card.

**Said nothing again, the person is told:** "The AI model stopped without finishing its answer. Ask again, perhaps in other words." Beside a card the answer just ends, as before, since the card says what was proposed. The same goes for a second try that fails before it does anything.

This isn't done:

- where anything in the answer was meant for Private, refused or proposed: told to go on, a model may write it again for others to see, in other words. For the same reason a bare input of a tool that writes is left as it is, unless it doesn't say Private, this AI can't know any Private page, and nothing the person wrote may ask for one ([decision 0174](0174-small-models-and-families.md));
- at the second try of an answer that claimed a change ([decision 0170](0170-an-answer-that-claims-a-change.md)), which gives the first one back;
- when the answer has used its tool calls, was cut off or was declined;
- for a tool's input, where the person spoke of JSON in the conversation.

## Consequences

- The second try is another request, metered like any other, within the same time and spending limits.
- If the second try fails for another reason and nothing was proposed, the person reads that reason.
- An answer about something Private that ends without a word isn't finished: the person asks again.
