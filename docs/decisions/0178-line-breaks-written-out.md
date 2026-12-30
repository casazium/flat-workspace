# 0178: Line breaks that came written out are made real ones

- Status: accepted
- Date: 2026-12-28
- Follows: [0140](0140-fields-left-out.md) and [0146](0146-title-said-twice.md)
- Evidence: "line breaks written out" and "a line break written out at the start of a text" in `apps/server/src/ai/given.test.ts`; "text whose line breaks came written out" and "a text that starts with a line break written out" in `apps/server/src/ai/chat.test.ts`

## What went wrong

Asked on staging for a handbook of five pages, `gpt-oss:20b` made all five, and escaped the line breaks of one of them twice. The page came as one heading with `\n\n` in it, in words, where its paragraphs should have begun. Of 70 recorded answers that make pages, at least 2 had such a page.

## Decision

Where chat takes Markdown for a page, line breaks that came written out are made real ones before anything else reads the text, so the card shows what the page will be.

- **Only in text without one real line break.** Text that has some more likely says `\n` because it means to. Text with some of each stays as written.
- **Only where at least one of them is very likely a break:** an empty line after a word, before the mark of a list, heading, table, quote or code block, before bold words, after a first heading, or between two sentences. Since 2026-12-30 also at the start of the text, before a heading, a to-do item, bold words, a link, an emoji, or a capital letter, which a list's mark, a quote or a bracket may come before: a proposal on staging read `\nThis page is final.`
- **Then the others are too, each looked at where it stands.** One stays written out in code in a line, inside quotes, in what `s/a/b/` replaces, in a formula such as `\neq`, in a folder such as `C:\new`, with a space on both sides, as in "the \n character", or before a comma or a full stop, as in "split at \n, then". A break that a block of code writes itself stays one.
- **Where it can't be told, the text stays as it was:** a first heading followed by a small letter, as in `# The file\name`; one alone at the end of a text; one at the start before a small letter. The card shows it, and nothing is made before Apply.
- **Tables are mended where they are read,** as before, for chat and MCP alike. A page's text through MCP is the caller's own and stays as written.

What the rule can still get wrong is code or a pattern outside quotes and code marks, in text with no real line break: `Send Hello.\nWorld to it`, a format such as `\nTotal: %d` at the start, or a folder with neither a drive nor a server, such as `docs\new`, in text that is mended for another break. And it leaves the breaks inside a quotation of several paragraphs as they came, since it can't tell them from those of a quoted piece of code.

## Alternatives considered

- **Sending it back to the model.** It costs an answer's time, and small models that are asked again lose other pages (0176).
- **Unescaping every `\n`.** Pages about code, folders and formulas would lose theirs.
- **Mending a table's text here too.** The reader does it already, and mending some of its breaks first kept it from mending the rest.
