# 0188: Answers in plain words

- Status: accepted
- Date: 2026-12-29
- Follows: [0132](0132-chat-rename-and-written-calls.md), [0144](0144-ids-in-answers.md) and [0175](0175-an-answer-that-says-nothing.md)
- Evidence: `packages/ai/src/aloud.test.ts`; "an answer that thinks aloud" in `apps/server/src/ai/chat.test.ts`; "an answer without tool names and ids" in `apps/web/src/ai/answer.test.tsx`; "a model that thinks aloud" in `apps/web/e2e/chat.spec.ts`

## What went wrong

Asked 219 things people typically ask, the small model showed its inner workings in 25 of its answers, as they are drawn in the panel:

- its thoughts, before the answer or in place of it: "The user asks: How do I import my notes? Need to check if there's a page";
- a tool's input: `{"query":"one on one notes"}I didn't find…`;
- its tools: "Dana has 5 tasks (get_rows)";
- ids: written with hyphens that only look like the id's own, so that the panel didn't know them; or tidied into "The new page id is the card below".

## Decision

**What the model writes before it uses a tool is taken back when it is only thinking, or only a tool's input.** The answer comes later. Words for the person ("I'll look at the policy first") stay.

**Thoughts in place of an answer are taken back, and the model is told once to answer,** as for an answer without a word (0175), and once in all for the two. Thoughts are never kept as an answer to come back to (0170).

It isn't told to go on where the thoughts speak of Private, or where the person's words may ask for something kept from others: the thoughts may be the only place where that was said, and what is made next would be for others to see. A question is the exception: it is asked for its answer again, with only the tools that read.

**Where it isn't told, or thinks aloud again, the thoughts stay.** They may be an answer after all, and an answer lost is worse than a clumsy one.

**Thoughts are known by two things together:** how they start ("We need to", "The user", "Let's"), and what only a model writes: one of its tools or their inputs by name, or the person's own message in quotes. The first version also took "the user wants", "the instructions say" and "page ID" for thoughts, and so took back a summary of a support ticket. Such thoughts now stay.

**The panel leaves out what a person can't use:** a tool named in passing ("(get_rows)", "using get_rows and search"), and the word ID where the id has become "the card below". A tool's name stays where the person has asked about tools in the conversation, as an AI app they connect has the same ones. Code and titles stay as written. Nothing stored or sent changes; this is only how an answer is drawn (0144).

## Measured

The same 938 answers, saved while earlier faults were fixed, treated the old way and the new:

| What an answer showed | Before | After |
| --- | --- | --- |
| Anything of these | 151 | 40 |
| "The page ID is the card below" | 71 | 8 |
| A tool's name | 40 | 18 |
| An id | 31 | 3 |
| A tool's raw input | 16 | 16 |
| Thoughts that the new rule knows | 9 | 0 |

The rule for thoughts took none of the other answers for one. Raw input that comes before a call is taken back now, but these answers were saved without saying where one round ended, so the table can't show it.

Asked anew, 20 messages twice, 5 of 40 answers showed something with the change and 4 of 40 without: too few to tell either way. The changes and cards proposed were as many.

## Tried and dropped

- **Telling the model not to write its tools' names, a call's input or an id.** Asked for a Recipes page with two pages inside, or a simple CRM, the small model then began 7 of 14 answers by saying that it had made them, without calling a tool. Without the line it did so in 1 of 10, which asked a question. It went on writing ids either way.

## Not done

- Thoughts in another language, or without a tool's name or the person's words, stay.
- Raw input of a tool that writes stays where it may have been meant for Private (0175), or is damaged: it may be all there is of what the person asked for.
- A tool's name can show for a moment while it is being written.
