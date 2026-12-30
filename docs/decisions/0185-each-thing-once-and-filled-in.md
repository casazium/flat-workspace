# 0185: Each thing once, and filled in

- Status: accepted
- Date: 2026-12-29
- Changes: [0176](0176-every-page-that-was-named.md) (a page proposed again with other text). Follows: [0149](0149-pages-written-in-full.md), [0173](0173-chat-that-finishes.md) and [0182](0182-what-was-asked-for-is-made.md)
- Evidence: "a row or a database made twice in an answer", "text that is only headings and empty places" and "pages for a list of subjects" in `apps/server/src/ai/chat.test.ts`; "one of a kind, and blanks" in `meant.test.ts`; "decision 0185" in `chat-databases.test.ts`

## What went wrong

Asked for three tasks, the small model made four rows: having lost count, it began again with the first. Or it made one with no name. Asked for a page for a birthday party, it made one with four headings and an empty bullet under each.

## Decision

**A row or a database that this answer already has a card for isn't offered again.** A row is the same when its database and name are, and no value differs: three lunches at three prices are three rows. Several in one round were meant.

**The person's words decide, not the model.** The first version told the model to "make the same call again" if two were wanted. It made the same call again, whatever was wanted: "buy cake" came three times. So:

- where the message is surely English, asks for no two of the same ("both", "twice", "three rows called …") and names the row once, it is refused every time; so is a database again, named or not;
- otherwise it is asked about once, and is a card if it comes again. So one too many is still possible in another language.

**A page again with other text goes the same way** (0176 took the third wording): where the person surely wants one, the first card stays, unless the new text is at least twice as long.

**A row without a name is asked for with one.** Beside rows that have names it isn't offered at all, unless the person asked for an empty one.

**Text that is only headings, labels and empty places is asked for filled in,** once in an answer, like a page with no text or one short line. That holds for text added to a page too, though a heading or a line across on its own is a change like any other. Not where the person asked for a template, an outline or a blank page, which is now offered at once: before, it was asked about too. Nor for Private pages (0149).

**What a page should have is said plainly:** three paragraphs or more, or headings with lists, and not what the page is for. "The whole page written out" had brought one more line.

**"Pages for architecture, coding standards and on-call" names three pages,** as a list after "pages:" does, so that chat goes on when it left some out (0176). "A new software team" no longer counts as a word about who may see them.

**A call that broke off within `"private": fals` isn't one for a Private page.** It was taken for one, and every page after it was refused.

## Measured

With the small model of our own server, three answers to each message before and after. It answers differently each time, so one of three more or less says little.

| Message | Before | After |
| --- | --- | --- |
| Three tasks: buy cake, order chairs, send invites | right in 1 of 3 | right in 3 |
| Three other tasks, on a board | right in 2 (one had a row with no name) | right in 3 |
| A wiki: a home page and pages for three subjects | all four in 2 | all four in 3 |
| A list of action items at the end of a page | empty or "Item 1" in 3 | real items in 1, a question in 1, "Item 1" in 1 |
| A birthday party page: guests, food, games, budget | headings with empty places in 3 | the same in 3 |
| Marketing, with three pages inside | empty or a line in 3 | the same in 3 |
| An agenda page, asked for in Japanese | thin in 2 | thin in 2, and no page in 1 |
| A course outline and a page for each of 4 lessons | all in 3 | all in 2; in 1, pages came twice in different places |
| Two tasks both called Follow up | both in 3 | both in 2 |
| Five houseplants, as a database | one in 3 (two of the same in earlier runs) | one in 3 |
| A page of only headings, or an empty one | as asked in all 6 | as asked in all 6 |

So counting is better, and text that this model leaves empty mostly stays so when it is asked for once more.

## Tried and dropped

- **Asking about every thin page of an answer, one by one.** The four pages of a marketing space stayed as thin as before, and in one of two answers the model gave up after the second of four lessons and only described the rest.

## Not done

- A page offered thin and then in full is two cards where the full text is twice as long. One card taking the other's place, as a new title does, would have to carry over the pages inside it.
- Pages with nothing said about them ("Marketing with three pages inside: …") mostly stay empty or a line long.
- The same page in another place is another page, as the same notes page inside each project is. A model that puts a page at the top and then again inside its outline makes two.
- The words for "two of the same" and "blank" are English.
