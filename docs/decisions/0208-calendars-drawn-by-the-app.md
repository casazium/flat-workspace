# 0208: The app draws calendars, and knows the US public holidays

- Status: accepted
- Date: 2027-01-01
- Follows: [0207](0207-calendars-and-breaks-in-cells.md) and [0082](0082-chat.md)
- Evidence: `apps/server/src/ai/draw.test.ts`, `apps/server/src/ai/holidays.test.ts`; "a calendar drawn by the app" in `apps/server/src/ai/chat.test.ts`

## What went wrong

0207 sends a calendar back when its dates are under the wrong weekdays. The grid then came right, but the holidays on it still came from the model: in four trials of one request MLK Day was on the wrong date in one, and first wrong and then right in another. Each took 51 to 192 seconds.

## Decision

**Chat has a tool, `add_calendar`.** The model gives a month, or up to twelve, and notes for its days. The app works out where every date goes. A note's date may be a rule, such as "third Monday" or "every Friday", which the app works out too.

- **What comes of it is a page's text, proposed like any other.** Before anything else looks at the call it becomes a new page, an addition to a page, or a change of one block. So the cards, Apply, undo and the rules for Private are those there were, and a tab that was open before this shows it as well.
- **A calendar that is on the page already is drawn again in its place,** under its own headings, and what is written on its days stays word for word. So "put the dentist on the 12th" needs only the note. Where a cell can't be told for sure to be a date and a note on it, such as one that is bold as a whole, or where a column is something else than a weekday, it isn't drawn again, as something would be lost: the model is told to change the table itself. Such a call is for one month.
- **A note stays in its day's cell.** Links and marked words in it are kept, and any other sign that means something in Markdown is written so that it doesn't.
- **A note on another weekday than the person named goes back to the model once:** told "every Friday", it worked the Fridays out itself and gave Thursdays.
- The names of days and months can be in any language, and weeks can begin on Monday.

**The app knows the federal holidays of the United States** (5 U.S.C. 6103), from 1986 to 2100, with the working day on which one that falls on a weekend is kept. They go on a calendar when asked for, and `public_holidays` lists a year's for anything else. Where the app puts a holiday in a month, the same one given as a note, or on another day of the calendar on the page, goes. Other countries' days of the same name stay in theirs. They are rules in our code: no service is asked, and no package was added.

The server runs its TypeScript in Node as it is, and the tests read it with another tool. A line that only the tests could read would have kept the server from starting, so a test now has Node read every file of it (`apps/server/src/node-reads.test.ts`).

## What it doesn't do

- The holidays of other countries, and days that aren't federal holidays, such as Valentine's Day, come from the model, with dates it may have wrong.
- The weekdays are in English unless the model gives the language: asked in Spanish, the small one sometimes leaves it out.
- A model may still draw a table itself. Then 0207 checks it.
- The calendar is a table on a page. It doesn't show a database's rows, and nothing on it reminds anyone.
- Connected tools (MCP) don't have it. Their models are larger, and write pages as they like.

## Alternatives considered

- **A calendar view of a database.** It is a feature of its own, and not what was asked of chat.
- **Giving the model an empty calendar to fill in.** It has to copy the whole table, and small models lose or move cells.
- **Taking holidays from a service.** One more thing that can fail, and be told what people plan.
