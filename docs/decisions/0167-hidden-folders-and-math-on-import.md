# 0167: Hidden folders stay behind on import, and math stays whole

- Status: accepted
- Date: 2026-12-26
- Evidence: `packages/import/src/archive/noise.ts`, `packages/import/src/readers/math.ts`, `packages/import/src/archive/hidden.test.ts`, `packages/import/src/math.test.ts`, `fixtures/open-formats/markdown/math`
- Follows: [0152](0152-links-in-double-brackets.md)

## Context

A folder whose name starts with a dot isn't shown to people by their computer. Programs keep settings there, and some keep what was deleted. The importer read them as any other, so a ZIP of a whole folder of notes made pages of deleted ones, and a program's thousands of files counted towards the 5,000 an import may have.

Math was read as Markdown. `$a*b*c$` lost its asterisks to italics, and `\{` its backslash. For `$ … $` the report said nothing, and for `$$ … $$` it said the text was kept when some of it wasn't.

## Decision

**What's in a hidden folder is left out, and the folder is listed,** once, as "1 hidden folder". One rule covers a ZIP, a dropped folder, a folder picker, loose files on the server and the command line. In the browser it's applied before anything is sent.

- **A picture, a recording or a document in one still counts,** by its ending, since some tools keep a page's files in a hidden folder. It comes only if a page shows it; otherwise it's named as left out, as any unused file is. When two have the same name, one people can see comes first.
- **A hidden folder someone chose themselves is read:** the folder they dropped or picked, or the only one in a ZIP. Hidden folders inside it aren't.
- **Hidden files outside such a folder** are read as before.
- Our own exports never have a hidden folder: a page's name can't start with a dot in one.

**Math is covered while the page is parsed, and put back after.** What's between the signs is replaced, character for character, by a character the page doesn't use. Every place in the page stays the same, and nothing in a covered formula can be read as formatting, nor pair with a sign outside it. No package, and the parser isn't extended.

- **In a line,** a `$` followed by a formula and a closing `$`, within one line of one paragraph, heading or cell. Money and names are none: `$5 or $10`, `US$`, `($)`, `$HOME`, or words between two signs.
- **A `$$` block** runs from one that starts its line to the very next, which ends its line, with no blank line between. After words, `$$` is often a price (`- Nopa $$`), so it starts none, and none starts or ends in a table. They're taken in order, so what's between two blocks isn't one.
- **What holds a link, a picture, a tag, an address, a hidden note, a highlight, bold or a word in italics isn't math.** A first version took `Budget ($) vs [[Plan]] ($)` for a formula, and lost the link.
- **It's checked before it's used.** Covering can change how the text round a formula is read. If any cover ends up outside a text's words, or out of order, or the page loses a heading, a list's item, a table or a link outside the formula, that formula is read as it was before. So is one in a text whose place in the page isn't known, beside a link in double brackets or a hidden note.
- **Each is reported** as kept as text, not drawn.

**When in doubt it isn't math,** and is read as before. Calling prose math would lose its links and formatting, while missing a formula loses what it lost already. Some are missed: a formula with a word in italics in it, or `Area: $$` with its formula on the lines below.

## Consequences

- A page with math in a line now has a change to report, where the report was silent before.
- A page already imported keeps its text until its file changes.
- An import of the same files again no longer finds pages it made from a hidden folder. Those stay as they are.
- A ZIP holding one ordinary folder beside hidden ones is now a ZIP of one folder, which isn't made a page, unless a hidden one has a file a page could show. Importing it again, after an import that did make one, makes its pages anew.
- Math with a blank line in a `$$` block, or over two lines between single signs, is still read as text.
- Pages with math are parsed twice, and a few times more where a formula has to be left out.
- An import previewed before this is deployed and applied after it may not find some of its files. Checking it again puts that right.
