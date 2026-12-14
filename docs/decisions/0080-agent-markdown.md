# 0080: Markdown for agents, both ways

- Status: accepted
- Date: 2026-12-14
- Evidence: `packages/export/src/markdown.ts` and its tests; `packages/import/src/agent.ts`, `build.ts` (`AgentBuild`, the `mention` and `card` targets), `readers/markdown.ts` (`readAgentBlocks`); `packages/import/src/agent.test.ts` (the round-trip property)
- Plan: [M6](../design/m6-ai-mcp.md), PR 2 ("Markdown, the tools, chat and agent edits"), "Markdown, both ways"

## Context

Chat and the MCP server (M6 PRs 2 and 3) let a model read pages and write to them. Models read and write Markdown well and our blocks badly, so a page goes to a model as Markdown and what it writes comes back through the importer's Markdown reader. CLAUDE.md lists `packages/export` for the Markdown exporter; nothing had made it yet.

Two things must not happen. People's own Markdown files must import exactly as before: no new reader version, no change to a fidelity score. And a page written out and read back must not change without saying so, or a model editing one paragraph could quietly damage the rest.

## Decision

- **`packages/export` writes our document as Markdown** (`writeMarkdown`): CommonMark with GitHub's tables, task lists and alerts. It works on `prosemirror-model` nodes of our schema, imports no editor library, and gives each top-level block's Markdown with its id, which tools will name blocks by.
- **An agent dialect** covers what Markdown can't hold, in forms that are still ordinary Markdown, so a model that doesn't know them reads sensible text:
  - **Mentions:** `[@Ada](fw-mention:user/ID)`, `[Plans](fw-mention:page/ID)` and `[2026-12-14](fw-mention:date/2026-12-14)`.
  - **Page links:** `[Plans](fw-page:ID)` alone in its paragraph.
  - **Link cards:** `[Title](fw-card:URL)` alone in its paragraph.
  - **Attachments:** `[name](fw-file:ID)` for a file, and `![alt](fw-file:ID)` for an image.
  - **Toggles and callouts:** quotes starting with `[!TOGGLE]`; `[!NOTE]` or one of GitHub's other alerts; or `[!CALLOUT icon]` with any icon, or none. The icon is percent-encoded but for letters, digits and characters past ASCII, so nothing in it is syntax. It is at most 64 characters with no control characters, both ways.
  - **Underline:** `<u>…</u>`.
  - **Ids:** ids are percent-encoded, so no character of one can end its link.
- **Reading the dialect is separate from importing.** `readAgentMarkdown` in `packages/import` reads through the same Markdown reader and document builder, with a flag the import screen never sets. With the flag:
  - there is no front matter, so a page starting with `---` starts with a divider;
  - the dialect's quote markers and an empty task box (`- [ ]` alone) count only when written unescaped, so escaped text stays text;
  - a link's label never adds text for pages, files and cards;
  - every block gets a new random id, never the importer's place-based one, which would collide with blocks already on the page.

  People's files import as before: the importer's tests and fidelity checks pass unchanged, and a test reads the dialect's forms through the importer to show they stay quotes, lists and links there.
- **What a model writes is checked against the person, not trusted.** The caller passes `AgentLookup`, and anything it doesn't vouch for comes back as its label, as text:
  - a mention of someone who isn't a member;
  - a page the person can't read;
  - an attachment that isn't this page's;
  - a date that doesn't exist (month 13 or day 32 as much as 30 February);
  - a card to an address that isn't http, https or mailto.

  A model can't make an attachment. **An image from the web stays an image only where the page already showed that address**; any other becomes a link to it, so a page never loads an address a model chose, where page text could ride along in the query.
- **The writer makes its Markdown read back exactly.** It escapes every character that could be syntax, and keeps spaces at a block's edges and line breaks inside text as character references. It writes a mark as `**`, `*` or `~~` only beside letters or digits, never straight after another delimiter and never around code, and as HTML otherwise. Inline code that holds a line break, a pipe in a table or a bracket in a link is written as `<code>`. In a table, a pipe in a link's address is `\|`. A card's address goes inside the angle brackets with its scheme when it needs them, so a parenthesis can't end it. A code fence is longer than any run of its character in the code. Lists of one kind side by side alternate their markers so they stay apart. An empty quote is written as `>`.
- **Bare addresses.** GitHub's parser turns bare addresses into links, and turns them again in the text after escapes are read. The writer escapes `http:`, `www.` and `@`. The reader keeps as text any link the parser didn't find in the source, which is only what the writer escaped. A bare address a model writes stays a link.
- **What's lost is listed, never hidden** (`LOSSES`, each with an example):
  - empty paragraphs, except where one must be (first in a list item or toggle, a task's first, alone in an empty block);
  - a table cell's second paragraph, which comes back after two line breaks;
  - header cells outside a table's first row;
  - cells aligned unlike the first cell of their column;
  - image widths;
  - code languages that are empty or have spaces;
  - carriage returns in code;
  - link cards titled with nothing or their own address;
  - callout icons that are empty, over 64 characters or hold control characters;
  - date mentions of dates that don't exist, which come back as their text.

  `Written.lost` names those a document has.
- **A property test holds it** (`agent.test.ts`). Arbitrary documents of our schema are generated, heavy on Markdown's syntax characters, every mark and block, and nesting three deep; each passes `parseDoc`. For each document the test checks two things. Writing then reading must give the same document up to `LOSSES`, applied by a function in the test. And when `lost` is empty, it must give exactly the same document. Addresses with pipes, unbalanced parentheses and `>`, any icon, invalid dates, and right-to-left text are among what it generates. It runs 400 documents each time. While it was being written it ran at 20,000 several times, and with an independent review it found sixteen cases, all fixed and kept as example tests.
- **Limits.** A page past the importer's limits (more blocks than a page takes, or a very long run of emphasis delimiters, which counts `_` in code too) fails to read with `ReaderLimit` rather than coming back changed. PR 2b's tools write a model's blocks, not whole pages, so they meet these only with a model's own very long text.

## Alternatives

- **remark-directive (`:::toggle`) for the dialect.** Directives read well, but it's a new dependency. Quotes with markers extend what GitHub's alerts already do, which models know.
- **Escapes alone to keep bare addresses as text.** GitHub turns them into links again after escapes are read, so no escape works. Breaking the text apart with HTML would add text a model sees.
- **HTML for every mark.** It always reads back, but bold is `**` in nearly everything a model reads, so `**` is used wherever it reads back safely.
- **Letting a model add any web image.** It's handy, but a page that loads an address with page text in its query is how a hostile page would carry data out. The image becomes a link instead, which still shows its address.

## Consequences

- PR 2's tools (decision 0081, next) send pages to models with `writeMarkdown` and read their writes with `readAgentMarkdown`, passing the person's access as `AgentLookup`.
- A Markdown export for people's own files, still to come, can add a plain dialect to `writeMarkdown`: the escaping and the property test carry over.
- CLAUDE.md's layout still says `packages/export` is "not yet created". That line is the product owner's to change, with `packages/ai`'s.
