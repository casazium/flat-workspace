# 0178: Line breaks that came written out are made real ones

- Status: accepted
- Date: 2026-12-28
- Follows: [0140](0140-fields-left-out.md) and [0146](0146-title-said-twice.md)
- Evidence: "line breaks written out" in `apps/server/src/ai/given.test.ts`; "text whose line breaks came written out" in `apps/server/src/ai/chat.test.ts`

## What went wrong

Asked on staging for a handbook of five pages, `gpt-oss:20b` made all five, and escaped the line breaks of one of them twice. The page came as one heading with `\n\n` in it, in words, where its paragraphs should have begun. Of 70 recorded answers that make pages, at least 2 had such a page.

## Decision

Where chat takes text for a page or a table, line breaks that came written out are made real ones before anything else reads the text, so the card shows what the page will be.

- **Only in text without one real line break.** Text that has them says `\n` because it means to.
- **Only where it can't be anything else:** an empty line between words, before the mark of a list, heading, table, quote or code block, after a first heading, or between two sentences. A page about `\n`, a folder such as `C:\new` and a formula such as `\neq` stay as written. A table of one line has no rows, so there any will do.
- **In text that is mended,** code in a line and formulas keep theirs, and a break that a block of code writes itself stays one.
- **Only in chat.** What comes through MCP is the caller's own text.

## Alternatives considered

- **Sending it back to the model.** It costs an answer's time, and small models that are asked again lose other pages (0176).
- **Unescaping every `\n`.** Pages about code, folders and formulas would lose theirs.
