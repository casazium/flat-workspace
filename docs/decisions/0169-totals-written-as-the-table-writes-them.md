# 0169: Totals written as the table writes them

- Status: accepted
- Date: 2026-12-27
- Evidence: `packages/schema/src/numbers.test.ts`, `apps/server/src/agent/summary.test.ts`, `apps/server/src/ai/chat.test.ts`, `apps/web/src/ai/figures.test.ts`, `apps/web/src/ai/ChatPanel.test.tsx`
- Changes: what chat is given by `summarize_rows` ([0163](0163-totals-from-chat.md))

## Context

Chat answered "5 628 000" beside a table that writes 5,628,000. Decklepad gave the model the plain number 5628000, and the model chose how to write it: with thin spaces one time, commas another, nothing a third. The table writes numbers as the person's browser does.

## Decision

**The tab says how its browser writes numbers,** as a locale in the `x-number-locale` header. The server holds to it only when it is a locale it knows, and otherwise gives plain numbers as before. It is never put in what the model reads.

**Each figure is also given written out** in that style: the counts, the sum, the average, the lowest and highest, for all rows and for each group, with percentages and amounts as cells show them. The table and the server use the same code, `@workspace/schema/numbers`. The plain numbers stay, for a tool's input: "5.628" can be five thousand or five and a half. The model is told to copy the written ones into its answer.

**An average is shortened** to two decimals, or to three digits that count when it is small. The exact one is still given beside it.

**The tab puts back a figure the model parts with spaces anyway.** The server sends the tab the same written figures. A number in the answer with the same digits as one of them, and spaces between its thousands, is shown as it was given. Any other number is left alone. So is one with commas or points in it, which could mean another number.

**Connected AI apps get what they got before.** Their person's style isn't known.

## Consequences

- **Tried on `gpt-oss:20b`** on a laptop, with 99 rows and five kinds of question. In American, German and French style it copied the figures in every answer that had them but one, where it wrote an average with a thin space. That is the case the tab now puts right. A row it proposed with the total in it held the plain number each time.
- `llama3.1:8b`, a much smaller model, wrote commas for a German reader, and made mistakes unrelated to this. Commas aren't put right.
- A number chat reads from single rows is still written as the model likes.
- A tab opened before the release gets plain numbers until it is reloaded.
