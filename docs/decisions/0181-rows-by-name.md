# 0181: Chat reads, finds and changes rows by name

- Status: accepted
- Date: 2026-12-28
- Follows: [0082](0082-chat.md) and [0163](0163-totals-from-chat.md)
- Evidence: `apps/server/src/agent/cells.test.ts`; `packages/ai/src/today.test.ts`; "rows by name" in `apps/server/src/ai/chat.test.ts`; "conditions on rows" in `apps/server/src/ai/given.test.ts`

## What went wrong

A cell holds the id of an option or of a person, not its name, and chat was given rows as they are stored. Of 200 typical prompts asked of `gpt-oss:20b`, those that needed some of a table's rows mostly went wrong. Asked for one person's tasks, it listed nine, one of them right, of the five there were. Asked to mark a task as done, it offered "In progress": it had picked the wrong id.

## Decision

**Chat reads rows as a person does:** each value by its property's name, options and people by theirs. What is empty isn't listed. Two properties of one name keep their ids, as nothing else tells them apart, and two people of one name have their id beside it.

**The server finds the rows.** `get_rows` and `summarize_rows` take `where`, a list of conditions that a row must all meet: a property or the row's title, an operator (`=`, `!=`, `<`, `<=`, `>`, `>=`, `contains`, `empty`, `not empty`) and a value, by name. The rows, their number and the figures are then of those rows only. A list goes on only with the conditions it began with. The instructions tell the model to use it, and not to pick rows out of a list. The field's description has an example and every operator: the template `gpt-oss:20b` runs with shows a list's description and leaves out what its items are, and without them the model spent all its calls guessing. Other words for an operator are understood in chat.

**Chat writes cells by name too.** They are turned into ids before the card is shown, and the card's input has only the ids, so Apply is as before. A value that can't go in its cell is refused at once, with the options there are, while the model can still put it right. Before, that showed when the person pressed Apply.

**Connected apps** ([0084](0084-mcp-server.md)) get `where`, but still read and write cells by id: theirs is an interface that people may have built on.

**Chat is told the day.** It was never told, and knew it only where the program that runs the model adds it. The person's app sends their own day, as their evening may be the server's tomorrow. A day that can't be anyone's now is not believed, and the server's is used. This week and the next are written out from Monday to Sunday: told only the day, the model gave wrong days for "this week" in both of two tries. This is the last line of the instructions, so the rest stays the same from one day to the next.

**A title cut short names no row.** The model sometimes writes "Renew..." for a row's title to save words, and applying such a card would have renamed the row. Beside new values it is left out where the row's title begins with it, though the person wrote it so too: "mark Renew... as done" says which row, and is no new name. The model is told that the row keeps its title. Any other goes back to the model once, unless the person wrote it or the row is already called that: given again, it is taken, as a name on a page may end in dots.

**A guest isn't told of other guests,** here as elsewhere: such a person is "Someone", and a condition with their name is refused as any unknown name is.

## Consequences

- All conditions must be met. "One or the other" takes two calls, or `!=`.
- Dates are compared by the day as it is written, as groups are. A month, or "in ten days", is for the model to turn into days.
- Rows can't be found by formulas, rollups or relations, which are worked out on people's devices. Chat says so.
- Asked to clear a value, the model gives null. A blank is refused for a change, since small models fill in every field, and left out of a new row.
- Reading rows is given up after 5 seconds, as working out figures was already.
