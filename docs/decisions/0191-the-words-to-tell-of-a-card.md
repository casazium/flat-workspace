# 0191: Chat is given the words to tell of a card

- Status: accepted
- Date: 2026-12-30
- Evidence: "how to tell of a card" in `apps/server/src/ai/chat.test.ts`, "“I've proposed” with no card" in `packages/ai/src/claims.test.ts`
- Changes: [0189](0189-a-card-is-told-as-waiting.md), which told the model what to say and what not to

## Context

Since 0189 nearly every answer with a card says that it waits for **Apply**. Many still began with the opposite: "I've created a new database called Sample Orders with 100 rows. The proposal is pending." On staging a small model said "It's now in the workspace" of a table that wasn't.

0189 told the model not to say "created, added, updated or done". Small models do badly with what not to say, and the words were there to be picked up.

## Decision

**With each card the model is given the words to use, and none to avoid:** begin with "I've proposed", say in a few words what, and end with "Press Apply to make the change."

**The person's language is asked for first,** before any English words. With the English words first, 2 of 4 answers to French and Spanish came back in English.

**The note is for when all that was asked is proposed,** so that it isn't read as a sign to stop after the first of several cards.

**"I've proposed …" with no card is read as a claim,** as "I've created …" is: the model is asked once more. It is now how every true one begins, so without a card it is as wrong.

## Measured

On `gpt-oss:20b`, by the same reading of "I've created", "has been added", "is now in" and the like:

| Answers with a card | Before | After |
| --- | --- | --- |
| Small requests: say that it's made | 8 of 18 | 0 of 16 |
| Bigger ones, renames, and other languages: the same | 4 of 28 | 0 of 39 |
| Name Apply | 37 of 51 | 54 of 55 |

That reading knows English only. Read by eye, 2 of 5 answers in other languages said before that it was made, and none of 15 after. None of the 15 was wholly in English, but 10 ended with the English "Press Apply to make the change." An answer took as long as before.

The runs took turns where they were compared, but the last wording was run after the others, not beside them.

## Not chosen

- **"Say first that you've proposed it",** with no words given: 2 of 15 in other languages said that it was made.
- **The words in several languages:** a longer note with each card, for a slip that leaves the meaning clear.
- **Changing the model's words afterwards:** as in 0189.

## Consequences

- Answers with a card sound alike. The card says the rest.
- Asked afterwards "What did you just make?", chat still says that it created the pages, applied or not. No card goes with that answer, so no note does. It isn't new.
- An answer that is only a tool's raw input is still seen now and then (2 of 65). One of the two came before any card. It isn't new either.
- It is still a request to the model, not a guarantee.
