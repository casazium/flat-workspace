# 0179: A new table has as many rows as were asked for

- Status: accepted
- Date: 2026-12-28
- Follows: [0158](0158-databases-from-chat.md) and [0176](0176-every-page-that-was-named.md)
- Evidence: `packages/ai/src/rows.test.ts`; "a table with another number of rows than was asked for" in `apps/server/src/ai/chat-databases.test.ts`

## What went wrong

Asked for a database of 20 sample books, `gpt-oss:20b` made one of 19 in 5 of 10 tries, and said that it had 20.

## Decision

**A new table with another number of rows than the person asked for goes back to the model once,** with how many it has and how many are missing or too many. If all there is to list is that many, it makes the same call again.

**The first table is kept.** It is offered if no other comes, whatever ends the answer but the AI being turned off or refused, or if the next one is further from the number. So asking never costs the person a table.

**The number is read from the message by patterns, in English,** as the names of pages are (0176): only one exact number, for one new table, from 2 to 200. "About 20", "20 or more", "two tables of 20" and "20 per genre" aren't counted. A wrong guess costs another try and nothing else.

**The model reads how many rows a table it proposed has,** so that it needn't say what it only meant to do.

## Consequences

- Such an answer takes about twice as long. A table of over 200 rows is taken as it comes for that reason.
- After the second try the table may still have another number of rows. The card shows how many.
- A number in an earlier message isn't known, nor one for rows added to a table that is there.
