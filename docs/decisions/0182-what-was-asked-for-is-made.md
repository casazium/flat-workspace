# 0182: What was asked for is made, and all of it

- Status: accepted
- Date: 2026-12-28
- Follows: [0170](0170-an-answer-that-claims-a-change.md), [0176](0176-every-page-that-was-named.md) and [0181](0181-rows-by-name.md)
- Evidence: `packages/ai/src/promises.test.ts`; `apps/server/src/ai/meant.test.ts`; "finishing what was asked" in `apps/server/src/ai/chat.test.ts`

## What went wrong

Of 200 typical prompts asked of `gpt-oss:20b`, eleven ended with nothing to apply, or with part of what was asked for. The reasons were few:

- It said what it was going to make ("I propose to add a database", "I'll submit the following call") and called no tool.
- It was refused once, for a page without text, and then said that the page was made.
- It gave "root" as the place for a page at the top of the workspace, and was refused until it gave up.
- It copied an id wrong or cut it short. That happened in one answer of eight, and cost calls even where the answer came right.
- It put a database inside a page it had just proposed, as it may do with a page, and was refused.
- Asked to change all of someone's tasks, it proposed five of ten, or the same one twice.

## Decision

**An answer that only promises a change goes back to the model once,** as one that claims a change does (0170). It is told that its words make nothing. Not where the answer asks the person something or waits for their word, where they only asked a question or asked for a text such as an email, or where anything may be meant to be kept from others: told to go on, a model may make that where they see it. If nothing comes of it, the first answer is given back.

**After a refusal it is told a second time,** and no more. Before, a model that was put right, tried and was refused could end by claiming the same again.

**A slip in an id is mended.** An id has 22 random characters. Where the first eight are those of exactly one id that the model was given in this conversation, that one is meant. Only ids it was given are looked at, and access is checked as ever.

**"Root" is the top of the workspace,** as leaving the place out is. Not where a page is called that, nor beside anything meant for Private in the same answer. "Workspace" or "Top" may be a page's title, and are looked for as one.

**A database goes inside a page of the same answer,** as a page does (0173): its card waits for that page's, and it is Private where that is. The button that makes them all says "Apply all 3" where a database is among them.

**Rows left out are named.** Where the person asks for a change to "all" or "every" and leaves none out ("except", "but"), and two or more rows of one list were changed, the model is told which of that list have no card, and asked whether they were meant. It is told once more if that brought some of them and not all. Only for a list that it picked out by conditions and that was given whole, and not for rows that read so already. If more are left than the answer has calls for, it is told to say so.

**The same change to a row makes one card.**

## Consequences

- An answer still has 20 tool calls, and each row takes one. A change to more rows than that takes more than one answer. One card for many rows would be better, and is a design of its own.
- Promises and "all" are read in English only. In another language an answer ends as it did.
- An answer may take one or two more rounds, which count as any other.
