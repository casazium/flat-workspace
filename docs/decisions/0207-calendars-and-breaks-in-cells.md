# 0207: A calendar goes by the real month, and a line break in a table's cell is one

- Status: accepted
- Date: 2027-01-01
- Follows: [0178](0178-line-breaks-written-out.md) and [0181](0181-rows-by-name.md)
- Evidence: `apps/server/src/ai/calendar.test.ts`; "line breaks written out in a table's cells" in `apps/server/src/ai/given.test.ts`; "a calendar in a page's text" in `apps/server/src/ai/chat.test.ts`

## What went wrong

On staging, chat was asked to add the US holidays to a page with a calendar for January 2027. The table it offered had two faults:

- **Cells read `1\nNew Year's Day`,** with the two characters. 0178 mends text only where it has no real line break, and a table in Markdown has one after every row.
- **The month began on a Sunday.** January 1, 2027 is a Friday. Every date was under the wrong weekday, and the holidays that fall on a certain Monday were on the wrong date with them.

## Decision

**In a table's cells, a written-out break becomes `<br>`,** which our reader turns into a line break in the cell. The real breaks around the table say nothing of those inside a cell, which can't have one.

- Each table is judged by itself, and at least one of its breaks must come before what begins a line: a capital, a figure, a letter of a script without capitals, an emoji, a list's mark or bold words.
- One stays as written in code, quotes, a format or a formula, and in the name of a folder: after a drive or a server, before more folders, or as `docs\new`. So does one at either end of a cell, which is more likely what the cell is about.
- Tables inside code aren't touched.

**Dates are checked against the real ones before there is a card.** When they are on the wrong weekdays, the model is told which, gets the month as it is, and is asked to call again with that. Three things are read:

- **A month laid out in weeks:** its headings are weekdays, its cells hold at least 14 different dates, mostly one after another, and the heading above it or the page's title names one month. It is wrong when a date is only under a wrong weekday. Dates left out, words in their place and the days of the months beside it are all right.
- **A whole date with its weekday right beside it,** in a sentence or a list: `February 20, 2027 (Monday)`.
- **A table** with a column headed Date and one headed Day. Asked for a page of holidays, the model wrote `Jan 1 2027 | Sunday`.

Without a year, this year's month and the next one's pass, and last year's where that is nearer.

**Each month of a page is sent back in two rounds at most, and then the table is offered as it is.** Nothing tells a wrong calendar from a plan of 30 days under weekday headings, which is as it should be, and nobody should be kept from a table for good. The card shows it, and nothing is made before Apply.

**A Private page's dates stay there.** After they are sent back, nothing that others would see is proposed in later rounds of that answer until that same page is offered, as with tables (0158). Its title and text wouldn't do to know them by, as the mended table is other text.

## What it doesn't do

- **Holidays still come from the model.** With the right layout it can find a third Monday, but nothing checks that it did, or that a holiday is one. In four trials of the request from staging with `gpt-oss:20b`, every grid offered was right. MLK Day was on the right date in two; one had it on the 16th, and one offered it on the 15th first and then on the 18th.
- Only English names of days and months are read, and dates as figures only as `2027-01-18`. Nor is a date without a weekday, which may still be the wrong one for its holiday, or a weekday under another heading, such as Observed. Nor is a calendar whose month isn't named near it or in the title.
- A table whose numbers run on under weekday headings, such as a plan of 30 days on a page named for a month, is sent back twice first.
- A whole page that came without one real line break is mended as 0178 says, so a break meant for a cell in it still splits the row.
- Text through MCP is the caller's own, and isn't checked.

## Alternatives considered

- **Telling the model in every request which day each month begins on.** It costs every question a few words for the sake of a few, and small models work the rest out wrong even so.
- **Moving the cells to the right places ourselves.** The dates would be right, and "MLK Day" would stay beside the 23rd.
- **A list of holidays of our own.** They differ by country and change. Those of the United States came after all, in [0208](0208-calendars-drawn-by-the-app.md).
