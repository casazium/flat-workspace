# 0148: Chat shows that it's working, what it does and for how long

- Status: accepted
- Date: 2026-12-24
- Follows: [0082](0082-chat.md)
- Evidence: `apps/web/src/ai/Working.test.tsx`; "while an answer is on its way" in `apps/web/src/ai/ChatPanel.test.tsx`; "chat working while it is closed" in `apps/web/src/workspace/Workspace.chat.test.tsx`; "a sign that chat is working" in `apps/web/e2e/chat.spec.ts`

## What went wrong

From Send until the model's first words or first step, chat showed nothing: only the Stop button in Send's place. Later it showed a small grey line that didn't move. A model on a workspace's own computer takes 30 to 95 seconds to propose a page, long enough to think it's stuck.

## Decision

A line under the conversation, **from Send until the answer is finished**, pauses included: three moving dots, what chat is doing, and the time.

- **What it's doing** comes from what the server sends: "Thinking", "Read “Launch”. Thinking", "Preparing a change", "Finishing the answer" after a card, and "Working" once there are words. Reading is said as done: it takes a moment, and the wait after it is for the model.
- **The server hears of a tool only when the model has finished writing the call,** so while a long page is written the line says "Thinking" or "Working", and "Preparing a change" just before the card. After its first words it isn't "Writing", because the model may be writing a page and not more words.
- **The time shows from 5 seconds on,** so a quick answer isn't timed. **From 30 seconds it adds "Still working. Longer pages take a while."**
- **With chat closed,** the dots are on the Chat button, and on a phone on the button to the page list, which the Chat button is behind.
- **For a person who asked for less motion** the dots stand still; the words and the time go on. A screen reader hears the words as they change, and not the seconds.

It says that the app is waiting for the answer, not that the model is well: a model that hangs shows the same line until the server's limit of three minutes ends the answer. If the server itself stops without closing the connection, the line stays until Stop.

## Not taken

- **Dots alone:** after 40 seconds they don't tell slow from stuck.
- **A progress bar:** nobody knows how long an answer will take, and a bar suggests someone does.
