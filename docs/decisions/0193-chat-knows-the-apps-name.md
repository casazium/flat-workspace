# 0193: Chat is told what this app is called

- Status: accepted
- Date: 2026-12-30
- Follows: [0184](0184-chat-knows-the-app.md), which told it never to name another app
- Evidence: "what chat is told this app is called" in `packages/ai/src/prompts.test.ts`, "what this app is called" in `apps/server/src/ai/chat.test.ts`

## Context

Asked for something the app can't do, chat now and then calls the app by another product's name: that it "doesn't provide a way to prevent all edits". Of about 1,400 different answers saved from our own test runs, 8 did so, 6 of them from before 0184.

Its instructions said never to name another app, but nowhere what this one is called. A model that wants a name takes one it was trained on.

## Decision

**The first line of chat's instructions names the app:** "You help someone in Decklepad, the app that their team's workspace is in". The name comes from the server's `PRODUCT_NAME`; `packages/ai` is given it and knows none itself.

## Measured

The requests chat sent the model at 12 moments of our test runs, in most of which it tells of something it can't do or is about to. Each was replayed 12 to 42 times each way on `gpt-oss:20b`, with and without the name in turns:

| | Without | With |
| --- | --- | --- |
| Replays | 276 | 276 |
| Answers in words (the others called a tool) | 138 | 129 |
| Named another product as this app | 2 | 0 |
| Named this app | 0 | 54 |

**This doesn't prove that it helps:** 2 against 0 can be chance. It shows that a model that is given the name uses it, and that it calls tools about as often as before. At one moment it called another tool more often, 27 of 42 against 16; with 12 compared, that can be chance too.

Fourteen everyday requests, twice each with the name, came out as they did before it.

## Not chosen

- **Looking for other products' names in an answer.** Product code names none of them, a list is never whole, and "import it from …" may be right to say.
- **Leaving the name out and forbidding more.** It was forbidden already.

## Consequences

- Chat says "Decklepad" where it said "the app" or "this workspace".
- It can still slip. A page that chat writes may name other tools as advice, which is fine.
- Whoever renames the product changes `PRODUCT_NAME`, and chat follows.
