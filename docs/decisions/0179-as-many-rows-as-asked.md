# 0179: A new table has as many rows as were asked for

- Status: accepted
- Date: 2026-12-28
- Follows: [0158](0158-databases-from-chat.md) and [0176](0176-every-page-that-was-named.md)
- Evidence: `packages/ai/src/rows.test.ts`; "a table with a few rows fewer than were asked for" in `apps/server/src/ai/chat-databases.test.ts`

## What went wrong

Asked for a database of 20 sample books, `gpt-oss:20b` made one of 19 in 5 of 10 tries, and said that it had 20.

## Decision

**A new table a few rows short of the number the person asked for goes back to the model once,** with how many it has and how many are missing. If those are all there are, it makes the same call again.

**Only a few, and only missing ones:** a fifth of the number at most, or one of a small number. That is what losing count looks like. A table with more rows than the number is offered as it comes, so a number that was no count of rows never takes rows away: "5 fruits and 5 vegetables" is a table of 10.

**The first table is kept.** It is offered when the answer ends without that table made again, or if the next has fewer rows still. The next is known by its title or its first two lines; any other table is offered beside it, also one with the same columns. Two things keep the first from being offered: the same table is meant for Private the next time, or the AI may not be used any more.

**The number is read from the message by patterns, in English,** as the names of pages are (0176): one exact number, for one new table, from 5 to 200. "About 20", "10 at most", "two tables of 20" and "20 per genre" aren't counted. Nor, where the message plainly says so, is a number of rows that are there already ("these 20 records", "my 20 customers"), or one with some left out ("except", "skip duplicates"): a model asked for more of those would make them up. Sample data is made up anyway, so there it is counted.

**The model reads how many rows a table it proposed has,** so that it needn't say what it only meant to do.

## Consequences

- Such an answer takes about twice as long. A table of over 200 rows is taken as it comes for that reason.
- After the second try the table may still be short. The card shows how many rows it has.
- A number read wrongly that is just above the count can get a table rows it needn't have, up to a fifth of the number. The card shows them before anything is made.
- A number in an earlier message isn't known, nor one for rows added to a table that is there.
