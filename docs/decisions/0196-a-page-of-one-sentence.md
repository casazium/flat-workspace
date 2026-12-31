# 0196: A page of one sentence, and Settings beside chat

- Status: accepted
- Date: 2026-12-31
- Changes: [0149](0149-pages-written-in-full.md) (a new page with only one short line) and [0128](0128-one-sidebar-one-settings.md) (the list of screens beside the one open)
- Evidence: "a page asked for with one sentence" in `apps/server/src/ai/chat.test.ts`; "a page of one sentence" in `apps/server/src/ai/meant.test.ts`; "beside chat, every screen of Settings fits in every width of window" in `apps/web/e2e/settings.spec.ts`

## What went wrong

Both were seen on staging.

- "Create a page called Row sync check with one short sentence" was refused, and refused again when asked for as a change: "a page must contain at least three paragraphs". There is no such rule. A new page of one short line is sent back once (0149), and the note asked for "three paragraphs or more", which `gpt-oss:20b` took for one.
- With chat open in a window 1024 px wide, a screen of Settings had 60 px. **Make an invite link** was drawn under chat, where it can't be pressed.

## Decision

1. **Where the person asked for one sentence or line, one is offered at once.** Told from English words in their last message. Not where those words are of a part of the page ("start with a one-line summary, then the goals"), or ask for more ("at least one sentence"). Text that is only headings is still asked about (0185).
2. **The note says first that a page may be that short,** and that the same call may be made again; only then what to write otherwise. It names no number of paragraphs. This is what helps in other languages.
3. **Beside chat, in a window up to 1400 px wide, the list of Settings goes over the screen,** with its links in rows so that the screen stays in sight. The invite button and the link's field may take a line of their own.
4. **In a window up to 860 px wide, the page list and chat beside a page are at their narrowest,** 200 and 280 px. They could be before, but never were: a column gets its widest before the page gets what is left. The page has 100 px more.

## Measured

With `gpt-oss:20b` on a Mac, a new conversation for each request:

| | Before | After |
| --- | --- | --- |
| A page with one short sentence: only that is offered | 0 of 4 | 4 of 4 |
| The same, asked in French | 0 of 3 | 3 of 3 |
| A page "that only says hi to the team" | 2 of 3 | 3 of 3 |
| Pages with no length asked for (five requests): at least 200 characters | 20 of 23 | 22 of 23 |

In one of the French answers a second card, with a longer text, was offered beside the one asked for.

## Known limits

- A page asked for in English with one sentence, where the model writes a note of what the page will hold, is offered with that note.
- Between 721 and 860 px, a page beside chat is still narrow: 241 px at the least. Closing chat gives it the room.
