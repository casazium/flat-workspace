# 0183: An open database is told as one

- Status: accepted
- Date: 2026-12-29
- Follows: [0142](0142-where-chat-puts-things.md) and [0145](0145-page-that-was-open.md)
- Evidence: "what kind of page is open" in `packages/ai/src/tools.test.ts`; "what the model is told of the open page" in `apps/server/src/ai/chat.test.ts`

## What went wrong

With a sprint board open, "add a task: call the printer" was offered for another database, called Tasks. With a table of customers open, "compare total spend in Austin and Denver" was answered from the expenses. Of 200 typical prompts, three failed like this.

The model was told "the page I have open" and an id. Nothing said that it was a table, so it searched the workspace for one and took what it found.

## Decision

**The model is told that a database is open,** and that a request about rows that doesn't say where may be about it: try this one first, and where it has nothing of the kind, search for the one that has.

**Not where the message, or the person's one before it, names another page or database.** The server finds those already (0142). The note is then what it was, word for word. The one before counts because "Ask again" and "add another there" go on about it. A row that is named changes nothing: it may be one of the open database's.

**An open row or page of text is told as before.**

**Its title isn't told,** as 0142 has it: other people may have written it, and what they wrote reaches the model only as what a tool returned. The model reads the title when it reads the database.

## Measured

`gpt-oss:20b` through the real server and page service, a local copy of the workspace of the 200 prompts:

| Open | Asked | Before | After |
|---|---|---|---|
| Sprint board | Add a task: call the printer, … | 0 of 3 | 12 of 12 |
| Customers | Compare total spend in Austin and Denver | 1 of 3 | 6 of 6 |
| Sprint board | Set all of Omar's tasks to high priority | 1 of 3 | 4 of 4 |
| Sprint board | How many tasks are there? | 1 of 4 | 7 of 7 |
| Sprint board | Add a task: call the printer (after a question about customers) | 1 of 3 | 3 of 3 |
| Sprint board | Which of these tasks are Omar's? (after a question about a policy) | 1 of 3 | 3 of 3 |

What was right before stayed so. With a table open and something else asked:

| Asked | Before | After |
|---|---|---|
| A question about another table | 15 of 15 | 17 of 17 |
| A question about a page | 7 of 7 | 7 of 7 |
| Text for a page that is named | 9 of 9 | 9 of 9 |
| A new page, or a new database | 4 of 4 | 8 of 8 |

A few runs each, by one model: enough to see what is broken, not to tell 90% from 100%.

## Tried and dropped

- **Saying it as a rule** ("unless I name another, the rows I ask about are in this database"). It mended the same prompts, but in 2 of 6 answers about customers with another table open the model looked no further and said there were none.
- **Telling it "database" where another page is named.** "Add a task to the Launch plan page" went into the open table in 2 of 4 answers, though nothing else was said of it. Before, 4 of 4 were right.
- **Telling an open row as a row, with its database.** "Add a line here" failed 3 of 3, where it had worked 3 of 3: the model said that a row has no text.

## Not done

- "Add another there", after something was added to a page, goes into the open table about as often as to the page, as it did (1 of 3 now, 2 of 3 before, with the same note).
- "Turn these notes into bullet points" is still sometimes answered in chat, with nothing to apply. It isn't a matter of which page is open: the model reads the right one.
- A one-word title counts as named only with its capitals (0142), so "how many customers" with another table open costs a search or two more than before, and "add a task to the roadmap page" may be taken for the open table.
