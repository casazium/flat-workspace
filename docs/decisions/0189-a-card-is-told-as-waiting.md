# 0189: A change on a card is told as waiting

- Status: accepted
- Date: 2026-12-29
- Evidence: "how to tell of a card" in `apps/server/src/ai/chat.test.ts`, `packages/ai/src/claims.test.ts`
- Changes: [0170](0170-an-answer-that-claims-a-change.md), which left a claim beside a real card alone

## Context

A change that chat makes is a card, and nothing happens until the person presses **Apply**. Each card says so. The words above it often said the opposite: "I've created the page", "The task has been added". Of 519 saved answers with a card, about 120 said that something was done and nowhere that it waits. A person who believes the words closes chat and loses the change.

Chat's instructions already say never to say that a change was made. A small model has forgotten that by the time it answers.

Now and then an answer still claimed a change with no card at all, in words that 0170 didn't know: "- Created a new page titled Recipes" in a list, "I updated the priority of every task to High".

## Decision

**The model is told how to say it with each card,** in what the tool gives back, close to where it writes its answer: "In your answer say that it's proposed and waits for them to press Apply, not that it's created, added, updated or done." A new title's card says so too.

**More claims are known:** a new page, database or row named in a list, and a task, priority, status, owner or due date that "I" set, marked or changed to something. As before, they are read only where nothing was proposed.

## Measured

On `gpt-oss:20b`, the two versions taking turns:

| | Without | With |
| --- | --- | --- |
| 16 requests for a change, twice: answers that nowhere say that it waits | 10 of 32 | 0 of 32 |
| Cards made for them | 53 | 54 |
| Three renames, three times: the same | 0 of 12 | 0 of 12 |

Earlier, 3 of 14 answers to a rename had not said it. The wider reading of claims, tried on 419 saved answers without a card, newly caught one, rightly, and took none for a claim that wasn't.

## Not chosen

- **Reading "the task has been set to Done" as a claim:** a right answer about a task says the same, and would be taken back.
- **Changing the model's words** from "created" to "proposed": it goes wrong with other languages and sentences ("I updated the priority").
- **One more line from the app** between the words and the cards: every card has that line already.
- **A line in chat's instructions:** the last one tried cost more than it gained ([0188](0188-answers-in-plain-words.md)).

## Consequences

- A text someone asks for, such as an email that says "I've marked the task as Done", can be read as a claim. The model is asked once more and may give it again.
- An answer may still say "I've created the page" and, in the next sentence, that it waits for Apply. [0191](0191-the-words-to-tell-of-a-card.md) changes the note for this.
- A table proposed with too few rows is shown only if the model doesn't make it again, and the model isn't told of that card.
- It is a request to the model, not a guarantee. The card stays what counts.
