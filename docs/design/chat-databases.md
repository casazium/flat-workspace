# Plan: chat can make a database

Status: **waiting for approval** (questions at the end). An independent reviewer read the first draft against the code, and it changed ("The review").

## Goal

Someone asks chat for a table of something, sees it on a card, presses Apply, and has a database with its rows in it.

Today chat can read a database, rename it, and add or change one row at a time. It can't make one. Asked on staging for "a new database with sample data of names, addresses, income, gender. make 100 rows", it said it didn't know how, and the button under the answer, **Ask for it as a change**, offered something that couldn't work.

Done when:
- that request ends in one card and, after Apply, one database with 100 rows;
- everything on the card is what gets made, and nothing is made in part;
- a database asked for as Private is never offered where others would see it;
- chat is no worse at what it does now, by the same 34 everyday requests as [0142](../decisions/0142-where-chat-puts-things.md);
- connected AI tools can do it too.

## What the model writes: CSV

One new tool, `create_database`, takes a title, where it goes, and **the whole table as CSV**. The server works out each column's type, with the reader imports use.

Two forms were tried on 2026-12-25, with the two models used for testing chat, given chat's real instructions and tools. Four requests, two tries each, the first step only:

| Form | `llama3.1:8b`: tables that could be read | `gpt-oss:20b`: tables that could be read |
| --- | --- | --- |
| Lists of columns and rows, as JSON | 0 of 8: every one came as text where a list belongs | 0 of 8: it looked for a page first each time |
| CSV | 8 of 8 | 4 of 8; it looked for a page first in the others |

CSV was tried again with up to 200 rows allowed, letting the model go on after looking around, three tries each:

| Request | `gpt-oss:20b` | `llama3.1:8b` |
| --- | --- | --- |
| The one above, 100 rows | 100, 100 and 103 rows, in 56 to 79 seconds with three running at once. One was read as a single column | 3, 3 and 0 rows |
| 10 sample customers | 10 rows each time | 10 rows each time |
| Tasks with status, due date and owner, 5 examples | 5 rows each time | 5 rows each time |
| The planets | 8 rows twice, once read as a single column; one page with a table in it instead | 8, 7 and 6 rows; one had no names |

These are small numbers of tries, enough to choose a form and not to promise a rate. What they show:

- **100 rows fit.** They took about 1,700 to 2,500 tokens, of the 8,000 a reply may have.
- **A small model says 100 and writes 3.** The card must say how many rows there really are.
- **Some CSV is damaged:** a table read as one column, or line breaks written as `\n`.
- **Types are mostly right.** "Status" in a table of 5 rows comes out as text, because the reader needs repeated values to see a choice.

## How it works

1. **The model calls `create_database`** with `title`, `csv`, and either `parentId` or `private`, as `create_page` has them.
2. **The server reads the CSV** and checks everything Apply will check. What it can't use goes back to the model, in words that say what to mend.
3. **The person sees a card** (below). Nothing has been written.
4. **Apply** sends the same title and CSV. The server reads them again, the same way, and makes the database, its columns, one table view and all its rows **in one upload, all or none**, as the person.

**One function turns a title and CSV into the whole database,** and both the card and Apply use it. It checks every cell as storage does, so a card is never shown that Apply would refuse for what's in it.

**The card carries a hash** of what was read: the title column, and every name, type, choice and cell. If a newer server reads the same CSV differently, Apply refuses with "changed", and the person can ask for a new card.

**Applying twice makes one database.** The database's id comes from the person, the key and the CSV's hash, and every other id from the database's. A key used before with another table is refused. Whether this key already made it is asked before the hash is compared, so a reply lost on the way doesn't lead to a second database.

### Reading the table

A small reader of its own, on the import's scanner and type finder. Imports read files as they do now.

**Mended without asking,** because the meaning is plain:
- a code fence around the whole text, and blank lines at the end;
- spaces between a comma and an opening quote. Unmended, `Ann, "12 Main St, Springfield"` comes to three values with stray quote marks.

**Sent back to the model,** saying what to mend and in which row:
- a quote that isn't closed, or text after one that is. An unclosed quote in the last column hides every row after it inside one cell;
- rows longer or shorter than the first line;
- `\n` written as two characters where there's no real line break;
- more than 200 rows, 20 columns or 100,000 characters. A table over a limit is never cut.

**Asked about once:** a table of a single column. Many are damaged, but a plain list is a fair thing to want.

**Commas only.** Guessing at a separator is what gave the single columns above.

**Types** are text, number, date, checkbox, select and link, found as imports find them. A column with a value its type can't store becomes text: `2026-01-05 10:00` looks like a date to the reader, and is refused by storage. Then one addition, for boards: a column called Status, Stage, Priority, Type or Category that came out as text is a select, if its values are at most 50 characters and there are at most 7 different ones. English names only, to begin with.

**The row's title** is the first text column, as in imports, or else the first column. It isn't made a second time as a property. Its heading isn't kept anywhere, so the card says which column it was. Titles follow the rules every title does: one line, at most 1,000 characters.

**A column with no values** is made as text. Columns with no rows are fine: "a database to track job applications" may need none.

Formulas, relations, people and several choices in a cell aren't offered. The person can add them, or change a column's type, once it's made.

### The card

- "New database “Sample people” at the top of the workspace", as for a page.
- Its columns, each with its type in plain words; the title's says "the row's title".
- The first 5 rows as a small table that scrolls sideways within the card, and always **the number of rows**.
- **"You asked for 100 rows. This has 3."**, when the person's message has one number followed by "rows" and the count differs. The app works that out, not the model. It's an extra: "10 sample customers" and other languages don't get it.
- Apply, Discard, and "Put it at the top instead" where a page's card has it.
- After Apply, **Open it**. The next answer is told the new database's id, so "add a row to it" works.

**A tab opened before the release** would get a card it doesn't know, and from reading the code would likely go blank. So the tab says, in a header on its request, that it can show one, and the tool is offered only then.

### Private

Chat has careful rules here: what was asked for in Private is never offered to the workspace instead ([0140](../decisions/0140-fields-left-out.md)). They are written for pages alone, so each place that names `create_page` must know `create_database` too. Two things are new:

- **The place is worked out before the CSV is read.** A table can be refused for its CSV, which a page can't. If it was meant for Private, by `private` or by the page it goes under, that is remembered before anything is sent back, or the mended table could return where others see it.
- **While a Private table is refused or sent back, later steps of that answer propose no change others would see:** no page, database, text or row. A page's text is recognised when it comes back. A table that returns as Markdown on an open page wouldn't be. Offering the table in Private lifts this.

"Put it at the top instead" sends the page it was first for, as a page's card does, so it's refused if that page has become Private.

### When chat can't do something

**Ask for it as a change** stays, for models that wrote an answer and made no call. If the answer to that button proposes nothing either, the line says, with no button: "Chat couldn't make this change. It can make pages, databases and rows, and change pages and rows. It can't change a database's columns." Where chat needs permission for Private, the line that says so comes first, as now.

### Connected AI tools

The same tool over MCP, at the read-and-write level, with the same limits. It makes the database at once, as `create_page` does there, and returns its id. It takes an `idempotencyKey`, so a retry doesn't make two. There is no card, so no hash. Guests have neither chat nor access keys.

### Taking it back

Moving the database to the trash takes its rows with it. The activity list says "Made a database", once, and not a line for each row.

## What changes

| Where | What |
| --- | --- |
| `packages/import` | The scanner and type finder exported for the server. Imports don't change |
| `apps/server/src/agent` | Reading the table; `createDatabase` and `previewDatabase`; the tool's description |
| `apps/server/src/ai/chat.ts`, `given.ts` | Proposing and applying; the Private rules, in each place that names `create_page`; fields left out |
| `apps/server/src/mcp/tools.ts` | The tool for connected apps |
| `packages/ai` | One line of instructions; the tool, and the id of what it made, among what is given back from earlier answers, without the hash; the stand-in for tests |
| `packages/db` | Migration 0054: the activity list allows `create_database` |
| `apps/web/src/ai` | The card, the header that says it can be shown, the line under an answer, the activity's words |
| `docs` | A decision record; the help page and M6's list of tools |

No new dependency.

One pull request, since a tool without its card, or a card without its tool, does nothing.

## Tests

Each with positive, negative and edge cases, and checked by breaking the code to see them fail.

- **Reading:** each type; every limit at, one under and one over; quotes, commas and line breaks inside values; each mend and each thing sent back; uneven rows; repeated and blank column names; other scripts and emoji; values that look like formulas or dates; no rows; an empty text.
- **Making it:** the whole table through the real upload path, then read back with `get_database` and `get_rows`; the rows in order; a refusal at the last row leaves nothing. 200 rows of 20 columns in a large workspace, timed, since it holds the workspace's lock: from the code, about five queries a row.
- **Applying twice:** the same key makes one; columns alone and then the same key with rows is refused, and adds nothing; a retry after the server reads tables differently finds the first one; two at once.
- **Access:** a viewer of the parent, someone removed or made a guest between the card and Apply, a parent moved to the trash or made Private meanwhile.
- **Private:** every existing test of 0140's rules, run for a database too, and the two mixed; a Private table sent back for its CSV that returns at the top of the workspace, as Markdown on an open page, and as rows.
- **The card is the truth:** for many made-up tables, what the card shows is what the database holds after Apply, and none is refused for its cells.
- **Old and new together:** a tab from before the release, against the new server.
- **In the browser:** ask, see the card, Apply, open it, find the rows; on a phone's width; with a keyboard; read by a screen reader as a table.
- **With real models:** the four requests above, and the 34 everyday ones before and after, three tries each. A longer instruction made a small model worse once before, and wasn't kept. If the 34 drop by more than the spread between two runs of today's version, the wording changes or this doesn't ship.

## Risks

- **A long wait.** 100 rows took about a minute here. Chat shows that it's working, but not the rows as they come. A slower computer can reach the three-minute limit, which ends the answer with nothing made. So 200 rows and 20 columns are ceilings, not promises: a wide table won't fit in one reply. When an answer ends for its length or time while a table was asked for, it says to ask for fewer rows or columns.
- **Made-up data that looks real.** A model asked for facts can get them wrong. This is no different from text on a page, but a table looks more certain. The card already says nothing changes until Apply.
- **A tool more to choose from** can make a small model choose worse. That's what the 34 requests are for.

## Not in this plan

- Adding, renaming or removing a column of a database that exists.
- Adding many rows to a database that exists: the same reading of CSV would serve it, and it's the likely next step.
- Making a database from a table already on a page, or from a file dropped on chat.
- Views other than a table.

## Questions

1. **How many rows at most?** Recommended: **200**. The request that started this wanted 100, and a model asked for 100 can write 103. Much more doesn't fit in one reply. Imports already write 250 at a time.
2. **Connected AI tools in the same pull request?** Recommended: **yes**. The work is the same function with another door, and the homepage now invites people to bring their own AI.
3. **Say so when the count isn't what was asked for?** Recommended: **yes**, on the card. Small models do this often, and it's easy to miss.

## The review

An independent reviewer checked the first draft against the code, and ran the reader on damaged CSV. It found that the approach works: one upload can make the whole database, all or none. It also found four things that would have broken this plan's own promises, all changed above:

- a table meant for Private, sent back for a slip in its CSV, could return where the workspace sees it;
- the same table could return as Markdown, which the comparison of texts wouldn't recognise;
- three kinds of damaged CSV got through, one of them hiding rows;
- the title went by "all different", so one repeated name in 100 would have made people's addresses the titles.

It also asked for the rules on applying twice, checking cells as storage does, tabs opened before the release, the new database's id, and a tighter rule for selects. All are in.
