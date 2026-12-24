# 0146: A page made in chat doesn't say its title twice

- Status: accepted
- Date: 2026-12-24
- Follows: [0140](0140-fields-left-out.md) and [0142](0142-where-chat-puts-things.md)
- Evidence: "a new page's text that starts with its title again" in `apps/server/src/ai/given.test.ts`; "a new page whose text starts with its title" in `apps/server/src/ai/chat.test.ts`

## What went wrong

Asked on staging for a page about ferries, `gpt-oss:20b` proposed one titled "Ferries" whose text began with the heading "Ferries". A page shows its title above its text, so it would have stood there twice.

## Decision

Where chat proposes a new page, headings at the start of its text that only say the title again are left off, with the blank lines after them. The card shows the text as it will be.

- **The same words only,** of any heading size. Capitals, spaces, curly quotes and marks around the words don't count as a difference. "Ferries of Norway" stays, and so does a first line that isn't a heading.
- **A heading alone** leaves no text, so the model is asked for some, as 0142 has it.
- **Only a new page in chat.** Text added to a page, and pages made through MCP, stay as written: there nobody asked chat for a page, or the caller's text is its own.
- **What was meant to be Private is compared as written too,** so the same text, with its title or without, isn't proposed for a page others see.

## Alternatives considered

- **Telling the model.** A longer prompt made the small model worse at other requests (0142), and this holds for any model.
- **Leaving the heading off in the page's view.** The text would still have it, in exports too.
