# 0163: The server works out a table's totals

- Status: accepted
- Date: 2026-12-26
- Evidence: `summarizeRows` and `getRows` in `apps/server/src/agent/tools.ts`, `apps/server/src/agent/summary.test.ts`, `chat.test.ts`, `mcp/route.test.ts`, `packages/ai/src/prompts.ts`
- Changes: [0081](0081-agent-edits.md), [0082](0082-chat.md) and [0084](0084-mcp-server.md), the reading tools

## Context

Asked for the sum of a column of 100 rows, chat answered with the sum of 50 and said the table had 50. `get_rows` told models it gave a hundred rows at a time but gave 50. It returned a cursor for more, which the model ignored, and nothing said how many rows there were. Even with every row in hand, a model that adds up a long list often gets it wrong.

## Decision

**A new reading tool, `summarize_rows`, for chat and connected AI apps.** It counts a database's rows, and works out a property's figures over every row the person may read, whatever filter their view has: sum, average, lowest and highest for a number; first and last for a date; how many are ticked for a checkbox; how many have a value for the rest. It can do the same for each value of another property, such as each status. The property is named by its name or its id.

- One statement in Postgres does the work, with exact decimals, so the groups add up to the whole. No limit on rows.
- At most 50 groups, the largest first, and how many were left out. Dates are grouped by day.
- Values a change of type or options set aside aren't counted, and the answer says how many there are.
- A summary that takes more than 5 seconds is given up, and the model is told there are no figures.
- Formulas, rollups and relations are refused, since they are worked out on people's devices. The refusal asks the model to say so rather than guess.

**`get_rows` and `list_pages` give 100 at a time,** as they said they did. `get_rows` also gives the table's number of rows, and says so when a list isn't all of them. A long list of either ends between two at 50,000 characters, where chat would otherwise have cut it in the middle of one.

**`get_page` on a database says that it is one,** and which tools read it. It used to answer with an empty page.

**Chat's instructions say never to add up or count rows itself.**

## Consequences

- **Tried on real models** on a laptop, with a table of 100 rows open and six questions: the sum, the average, how many rows, a total for one group, who has the most, and the total of a formula column. `gpt-oss:20b` got 1 of 6 right before, answering from 50 rows and adding up a column it couldn't read, and 12 of 12 after, in two rounds. `llama3.1:8b`, a much smaller model, got 4 of 6 after, and said it couldn't do the other two. It wasn't tried before the change.
- Which row has the highest value still takes a second look through the rows, so in a table longer than one list a model may not find it.
- Filters, such as the sum for one city since March, aren't offered beyond groups.
- A tab opened before the release says "Preparing a change" for a moment while figures are worked out.
