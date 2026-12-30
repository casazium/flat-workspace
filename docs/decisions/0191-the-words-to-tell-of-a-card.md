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

On `gpt-oss:20b`, by the same reading of "I've created", "has been added", "is now in" and the like, which knows English only:

| Answers with a card | Before | After |
| --- | --- | --- |
| Small requests: say that it's made | 8 of 18 | 0 of 16 |
| Bigger ones, renames, and other languages: the same | 4 of 33 | 0 of 39 |
| Requests of which chat can do only a part: the same | 4 of 6 | 0 of 6 |
| All: name the **Apply** button | 29 of 57 | 60 of 61 |

The last wording was run after the old one, not in turns with it, but for the third row. An answer took as long as before.

**In other languages** (French, Spanish, German, Portuguese, Italian), read by eye: 3 of 9 said before that it was made, and none of 15 after. None of the 15 was wholly in English, but 10 ended with the English "Press Apply to make the change.", where none had before.

**The new claim** changes nothing on 468 saved answers without a card: it took none wrongly, and caught none.

## Not chosen

- **Naming the words that aren't true** beside those to use: 3 of 17 still said that it was made. It is the best sign that a small model does badly with what not to say.
- **"Say first that you've proposed it",** with no words given: 2 of 15 in other languages said that it was made.
- **The same note without the button's name in English:** of 15 in other languages, most called the button "Appliquer", "Aplicar" or "Applica", which it isn't called here.
- **"When there is nothing more to propose",** for requests that chat can do only in part, and asking for the last sentence in their language too: no better on the first (0 of 6, as now), and 1 of 10 in other languages said that it was made. Half of those still ended in English.
- **The words in several languages:** a longer note with each card.
- **Changing the model's words afterwards:** as in 0189.

## Consequences

- Answers with a card sound alike. The card says the rest.
- Someone who reads no English may miss the sentence that says to press Apply. The rest of the answer says that it's proposed, and the card has its button.
- Ideas or a drafted text that say "I have proposed three options" are read as a claim where nothing was proposed. The model is asked once more, and may give them again.
- Asked "What did you do?" of an earlier card, chat may rightly say "I've proposed setting it to High", and the line under the answer then says that this answer proposed nothing.
- Asked afterwards "What did you just make?", chat still says that it created the pages, applied or not. No card goes with that answer, so no note does. It isn't new.
- An answer that is only a tool's raw input is still seen now and then: 2 of 71 here, one of them before any card, and none of the 65 before. Earlier runs had them too.
- It is still a request to the model, not a guarantee.
