# 0152: Links in double brackets, and a report that says what wasn't understood

- Status: accepted
- Date: 2026-12-24
- Evidence: `packages/import/src/readers/signs.ts`, `packages/import/src/brackets.ts`, `packages/import/src/signs.test.ts`, `fixtures/open-formats/markdown/brackets`
- Plan: [A guided import](../design/guided-import.md), parts 1 and 2

## Context

`[[Name]]` arrived as text with its brackets, and the report said nothing about it. Nor did it mention highlights, hidden notes, titled callouts, math or labels. A folder whose every such link was broken was said to carry over 94% exactly.

## Decision

**No new package, and the parser isn't extended.** The page is parsed as before. Our signs are found in its source by their places, and the parsed text is cut there. Text that turns out to be none of them is therefore read exactly as it was, which a test compares over thousands of random texts. The cost is matching a text to its source, past escapes and references like `&amp;`. Where the two can't be matched, nothing is cut.

**A link is settled once every file is read,** by path, then name, then alias. One that fits several files isn't guessed at: its text stays, and the report names the files. The page's own title is shown, as for any page link; other words are left out and reported.

**Highlights** become bold. `==` counts only where a comparison couldn't stand, so `x[0]=="a"` is left alone. **Hidden notes** are left out, since showing one could reveal something private. **A callout with a title** has it as its first line, in bold. Kinds beyond the five we had take the nearest one's icon. **Math and labels** stay as text. Each is reported.

**Hiding what people can see is worse than showing a note,** so a note is left out only when it surely is one, and anything that may be one is kept and reported:

- `%%words%%` in a sentence, with no space just inside and no letter or digit just outside; a note with its line to itself; and what's between two lines holding only `%%`, also in a quote or a list.
- One in a sentence starts with a word, a link, emphasis, a mention, a tag or an emoji. Percentages (`50%%`), formats (`%%s`), a batch file's `%%i` and `"%%"` in quotation marks are none.
- After a `%%` with no partner, no later block is taken out. The next `%%` could close that one or open another, and guessing wrong would hide the page between two notes.

**Nothing is read in code, web addresses or what a link points to.**

**Only for people's files.** What Chat and AI tools write, and our own export, are read as before.

**A CSV cell holding only `[[Name]]` is the name,** or its own words after a `|`. A folder or a `#` in it is kept, since one file can't tell `[[and/or]]` from a path. When the file is imported again, a row or a choice whose name was imported with its brackets is still matched.

**Elsewhere, brackets stay text and count as links that don't work:** in HTML, in the fields at the top of a page, among other words in a cell, and where a Markdown table's columns split them.

**The report counts links between pages,** and says how many work before it gives any percentage. Web addresses, parts of a page and missing files aren't counted. Nor are links on a page that couldn't be made. A report kept from before has no such line.

**A file no page shows is "left out".** It always was: the import only brings files that pages use.

## Consequences

- Our published scores fall, since the new test folder is made of things that change: Markdown from 0.85 to 0.78, CSV from 0.83 to 0.82. No construct in an existing test folder scores lower, apart from callouts of an unknown kind, which are now reported.
- The count is made before a member leaves a table out. Links to it then become text saying it wasn't imported.
- Two rows whose titles differed only by their brackets now have one title, so a re-import tells them apart only by their order.
- A page already imported keeps its brackets until links can be mended on a later import (part 5 of the plan).
- In a Markdown table, `[[Name|words]]` must be written `[[Name\|words]]`. The other form is split by the table's own rules, and reported.
