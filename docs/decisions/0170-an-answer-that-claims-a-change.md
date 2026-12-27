# 0170: An answer that claims a change it didn't make

- Status: accepted
- Date: 2026-12-27
- Evidence: `packages/ai/src/claims.test.ts`, `apps/server/src/ai/chat.test.ts`, `apps/web/src/ai/ChatPanel.test.tsx`, `apps/web/e2e/chat.spec.ts`
- Changes: the note of [0132](0132-chat-rename-and-written-calls.md) and [0138](0138-chat-knows-what-it-proposed.md) under an answer that proposed nothing

## Context

Asked to "add the incomes of all the customers", chat gave the right total and then said "I added this as a new row titled Total Income". It had proposed no row. The note under the answer said that no change was made, but it said so under every plain question too, so it was easy to pass over. Chat's instructions already say never to claim a change. Small models do it anyway.

## Decision

**The words are read for a claim,** by patterns, with no model: "I added a row", "The title has been changed", "Created the page". What it denies, quotes, offers to do, or plainly tells of the past ("updated by Ann on Friday") isn't one. The reading is only used where nothing was proposed, so a wrong guess costs another try or a note that is firmer than it need be, and never hides a change. Words asked for as text, such as a list of what a team changed, can be read wrongly.

**The model is told once.** An answer that claims a change and proposed nothing is taken back, and the model told that nothing was proposed: propose it, or answer without the claim. If the second try is empty, cut off, stopped or fails, the first answer comes back. This isn't done where an earlier answer's proposal may be meant, or where a Private page was refused.

**If a claim is still there, the note says so:** "Nothing was added or changed, whatever this answer says." It has the same **Ask for it as a change** button.

**A plain question has no note.** "What is the total income?" with an answer that claims nothing ends there. Anything unsure keeps the note.

**Chat's instructions say that "add the incomes", "add up" and "total" ask for a sum.**

## Consequences

- **Tried on `gpt-oss:20b`** on a laptop: "add the incomes of all the customers" gave the sum and proposed nothing ten times out of ten. Asked for a row or a page with the total, it still proposed one, once after being put right.
- The person may see an answer appear, go, and be written again. The second try is another request, metered like any other.
- Claims are only known in English. In other languages the plain note stays, under questions too.
- A claim beside a real proposal isn't looked at: the card shows what will change.
