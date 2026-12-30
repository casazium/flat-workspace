# 0194: Italics in chat answers are italic, and a list's stars are dashes

- Status: accepted
- Date: 2026-12-30
- Evidence: "italics and lists of stars" in `apps/web/src/ai/answer.test.tsx`
- Changes: [0144](0144-ids-in-answers.md), which showed bold as bold and nothing else

## Context

On staging, chat answered "adding a new customer called **Harbor Cafe** to the \*Customers\* database", with the name between two stars. Models mark names so, though they are asked for plain text. Of 1,404 saved answers of `gpt-oss:20b`, 105 had words between single stars, and 18 a list whose lines began with stars.

## Decision

- **`*words*` are italic,** by the rules bold has: not in code, sums, paths or patterns for files (`*.ts`), and not where an English letter or a digit touches the stars from outside: other scripts put no space there (`这是*重点*内容`). A star that stands for itself stays: before a bracket, a quote or a comma, as in `COUNT(*)` and `10%*, up from 8%*`. Italics hold no bold; bold may hold italics. A page's id inside is its title, and a proposal's is left out, as in bold.
- **A line that starts with a star and a space starts with a dash,** as the lists that chat is asked for do. Blocks of code stay as written.
- **While the answer is being written,** words are italic from their first star, so that no star shows and goes again. A block of code that isn't finished is left as it is, for bold too.

Everything else stays text, for the reasons in [0082](0082-chat.md): no headings, images, tables, code or links to elsewhere.

## Tried on the saved answers

The old and the new drawing of the same 1,404 answers differ in 123: 129 italics and 66 lines of lists, none of them wrong. Written out letter by letter, no answer with single stars shows one that is gone in the end. Outside code, one answer still shows stars: a slash in bold, `**/**`, which looks like a pattern for files.

## Not chosen

- **Taking the stars out and leaving the words plain.** What the model stressed would be lost, and bold keeps it.
- **Asking the model not to write them.** It is asked already.
- **`_words_` in italics.** None of the saved answers used it, and names in code are full of underscores.

## Consequences

- A note at the end of an answer that starts with a star, for a star after a price, starts with a dash instead.
- Three stars around a word (`***word***`) still show. No saved answer had them.
- `f(*args` may look italic from its star until the answer is done.
- A pattern such as `*notes*`, written outside code, loses its stars.
