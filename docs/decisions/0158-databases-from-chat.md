# 0158: Chat makes a database from a CSV

- Status: accepted
- Date: 2026-12-25
- Plan: [chat-databases.md](../design/chat-databases.md)
- Evidence: `apps/server/src/agent/table.test.ts`, `apps/server/src/agent/databases.test.ts`, `apps/server/src/ai/chat-databases.test.ts`, `apps/web/src/ai/NewTable.test.tsx`, "a new database" in `apps/web/e2e/chat.spec.ts`

## Context

Chat could make pages and rows, but not a database. Asked for one, it wrote a table as text, or said it couldn't.

## Decision

**One tool, `create_database`, takes a title and the whole table as CSV**, at most 200 rows, 20 columns and 100,000 characters. In our measurements small models wrote a CSV far more reliably than lists of values in JSON. Connected AI tools get the same tool.

**Our server reads the CSV, not the model.** The importer's own rules choose each column's type. The card shows the columns with their types, the first five rows and the number of rows, all from what was read.

**All of it is made, or nothing.** Apply sends one upload of the page, its columns, a table view and every row. The card carries a hash of the table it showed. If the server would now read the same CSV differently, it makes nothing and says so. One key makes one database, however often it is sent.

**A slip is mended only where its meaning is plain** (a code fence, blank lines at either end, spaces around quoted values, line breaks all written as `\n`). Anything else goes back to the model with the row it is in. No row or value is ever dropped or cut to make a table fit.

**The card says when the number of rows isn't what was asked for.** It looks for one number plainly asked for ("make 100 rows"), and says nothing of ranges, limits or rows the person has already: a wrong warning is worse than none.

**A table meant for Private is offered nowhere else.** It is meant for Private when the call says so in any words but a no, or names one of the person's own Private pages to go under. Refused for anything at all, it could come back as text on a shared page or as rows, which nothing would recognise. So from then until that same table is offered in Private, the answer proposes nothing others would see, a new title for a shared page included. The table is known by its title or its first line. This adds to the rules for Private pages in [decision 0140](0140-fields-left-out.md).

**The server offers the tool only to a tab that says it can show the card**, in the `x-chat-shows` header. A tab opened before a release would otherwise be sent a card it doesn't know.

## Choices beyond the plan

- **The first column names the rows**, unless it isn't text (an ID, a date) or is a stage such as Status. Then the first column of text does. A first column of names that repeat stays the title.
- **Status, Stage, Priority, Type and Category become selects** with up to seven different values, even if none repeats. The importer waits for a repeat, which a short example table may not have.
- **Versions and codes stay text**, by the column's name (Version, ID, Zip, Phone, SKU), or when one column has both 1.9 and 1.10. As numbers, 1.10 would become 1.1 and 90210 would show as 90,210. An import asks about these; here nobody is asked.
- **`45%` is stored as 0.45**, which the app shows as 45%, by the importer's own reading.
- **A table of one column is asked about once.** Often its commas were lost; sent again, it is accepted. A single heading that contains semicolons, tabs or bars is always sent back.
- **An answer ended by a limit after its card** (three minutes, 20 tool calls or its cost) says that what it proposed can still be applied, not to ask again. A slow model was seen making the whole table and running out of time on its closing words.
- **After "Ask for it as a change" brings no change**, the button isn't offered again. The panel says what chat can change.

## Not chosen

- **An empty database, then rows one card at a time.** A hundred cards to press.
- **Making up rows on the server.** They would look like the person's data and be ours.
- **Changing a database's columns from chat.** A separate step, with its own risks to what is already there.

## With real models

| | Before | After |
| --- | --- | --- |
| `gpt-oss:20b`, 47 everyday requests, one run | 37 | 39 |
| `gpt-oss:20b`, 5 table requests, one run | – | 5 |
| `llama3.1:8b`, 34 everyday requests, first runs (about four each) | 52% | 47% |
| `llama3.1:8b`, the same 34, three more runs each, taken in turn | 45 of 102 | 46 of 102 |
| `llama3.1:8b`, 5 table requests, two runs | – | 3 of 10 |

The plan's limit was a drop greater than the difference between two runs of the old version, which was 2 of the 34. The first runs came near it (1.5), so both versions were run again, and the drop didn't show. Over all the runs it is 0.8 of 34, no more than chance gives; a small real one can't be ruled out.

**A small model still makes tables badly.** It writes "…" for rows, or the wrong number of them, and never made the 100 that were asked for. What it leaves out is refused or said on the card. A bigger model is the answer to that, not more wording.

## Going back a release

A server from before this one doesn't know `create_database`. A tab that had such a card would get its next question refused until **New chat** is pressed.

## Cost

One upload of up to about 420 changes, which holds the workspace's lock while it is written: about half a second for the largest table on a development machine.
