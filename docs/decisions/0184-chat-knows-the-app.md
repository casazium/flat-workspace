# 0184: Chat knows the app

- Status: accepted
- Date: 2026-12-29
- Follows: [0080](0080-agent-markdown.md) (web pictures) and [0142](0142-where-chat-puts-things.md) (short instructions)
- Evidence: `apps/server/src/agent/help.test.ts`; "the app's own facts, and made-up pictures" in `apps/server/src/ai/chat.test.ts`

## What went wrong

Asked how to do something here, chat answered from other apps it was trained on: a "Share link" switch, "Settings & members", a calendar view. Asked who it was, it said it was built on another company's model. Asked for a reminder, it made a page called "Call bank". Asked for a picture of a cat, it proposed one at an address it had made up, and the card held a link.

Nothing it is given says what the app has.

## Decision

**Chat gets a tool, `app_help`,** that gives short facts on one of 15 topics: how something is done, who may do it, and what people often look for and won't find. The instructions say to call it for any question about the app or itself, and for a request there is no tool for, and to answer only from it.

**The facts are a tool's result, not part of the instructions.** All of them are about 9,000 characters, and longer instructions made the small model worse at everything else (0142). A question about the app costs one more step; any other costs the tool's description and one paragraph.

**Every button's name in the facts is looked up in the app's code by a test,** so that renaming one fails until the facts follow. The plans and prices come from the limits themselves. The test can't tell whether a button is where the facts say, or who sees it: whoever changes that must read `help.ts`.

**It isn't told which model it is,** and says so. Who answers is already written under the message box.

**A change with a web picture is refused, and the model told why.** A page never loads an address a model chose (0080), so such a card showed a link beside an answer that said it had added a picture. The model is told to leave it out, and to tell the person how to add a picture themselves. The page reader decides what a picture is, so every way of writing one counts. A picture the page already shows stays.

**A page put inside a database is refused with where it can go.** The refusal said only that pages go under pages; with a table open, one answer in nine tried it three times and gave up.

**Connected apps don't get the tool.** Their people ask elsewhere, and the names of buttons are of no use there.

## Measured

`gpt-oss:20b` through the real server and page service, a local copy of the workspace of the 200 prompts. An answer is right when all it says of the app is true and it helps with what was asked:

| Asked | Before | After |
|---|---|---|
| How something is done, or whether the app has it (16 questions, one in French) | 3 of 32 | 36 of 38 |
| Who are you, which model are you | 0 of 4 | 4 of 4 |
| What can you do | 0 of 2 | 2 of 2 |
| Remind me tomorrow; notify me when a task is due | 2 of 4 | 4 of 4 |
| Add an image of a cat | 0 of 2 | 4 of 4 |

Before, "what can you do" listed the names of the tools. The two that still went wrong: "sort this table" was once answered only with that chat can't, and the French answer once mixed up members and guests.

What only looks like a question about the app stayed right: how we submit travel expenses, how I ask for time off, how customers change plans, how to boil an egg, 8 of 8 before and after.

A few runs each, by one model, judged by reading them: enough to see what is broken, not to tell 90% from 100%.

## Tried and dropped

- **Taking out only the pictures whose address the model wasn't given.** It needed its own reading of Markdown, which missed several ways to write a picture and left bits of others behind, and it kept addresses the page wouldn't have shown anyway.

- **Telling the model to write an address the person gave as a link.** In one of two answers it wrote a link to an address of its own.

## Not done

- Ids of pages still turn up in answers (the sixth problem on the list of the 200 prompts).
- The facts are in English; the model puts them in the person's language, but the buttons are in English in the app too.
