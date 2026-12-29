# 0180: A card shows text as it will read

- Status: accepted
- Date: 2026-12-28
- Follows: [0178](0178-line-breaks-written-out.md)
- Evidence: "for a person to read" in `packages/export/src/markdown.test.ts`; "a card's text" in `apps/server/src/ai/chat.test.ts`; "text made a new page instead" in `apps/web/src/ai/ChatPanel.test.tsx`

## What went wrong

On staging, a card for a new page began "Welcome aboard\!". The page itself was right. A card's text was written as Markdown that a program can read back exactly, so every sign that can mean something in Markdown had a backslash, and bold that ends in a sign was `<strong>Note:</strong>`.

## Decision

**A card's text is written for the person:** the same Markdown, without escapes in text, with stars for bold also beside a sign and once around all that is bold, addresses as they are, and a line that breaks on the page as a new line. A pipe in a table's cell keeps its backslash, or it would look like another column, and a break in a cell or a heading is `<br>`.

**Nothing reads it back.** Apply takes the text the model wrote, as before. What agents read of a page, and exports, keep their escapes.

**A new page's title from a text's first heading** (0142) may now have such signs, as in "What's new!". If the text as the model wrote it has that heading in another form, the heading stays in the page and on the card.

## Consequences

- A sign that is text looks on the card like one that means something: a star, or a `#`, `-` or `>` where a line starts. The page shows which it is.
