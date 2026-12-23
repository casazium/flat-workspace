# 0132: Chat renames pages, and a tool call written as text is never an answer

Date: 2026-12-23. Status: accepted.

## What went wrong

Someone using chat with a small model on the workspace's own AI service asked it to change a page's title. It asked
them for a block's id and hash; then it wrote its tool call out as JSON after a sentence of prose; then, told to go
ahead, it said the title was changed. Nothing had changed, and nothing on the screen said so.

- No tool could rename a page: `update_page` changes blocks, and only `create_page` and the row tools take a title.
- A call written as text was refused only when it was the whole answer (decision 0082), so prose before it let it
  through. When it was caught, the person was told only that the answer couldn't be finished.
- A claim with no proposal behind it looked like any other answer.

## Decision

1. **`rename_page` (page id, title)** for pages and databases, in chat and over MCP at the read-and-write level. A row's
   title stays with `update_row`. It goes through the upload path as the person, like every other write, and is
   recorded as `rename_page` (migration 0049 allows the action). A blank title is refused.
   - In chat it is a proposal, "Rename “Old” to “New”". The proposal carries the title it was made from (`was`), and
     Apply refuses with "changed" when the page has another title by then. A retry with the same key is answered as the
     first was, while the person can still change the page. The check comes just before the write, not in its transaction: a title typed in that instant is
     overwritten, as when two people type a title at once.
   - Over MCP there is no `was`: the call is made at once, as `update_row`'s is.
2. **The instructions** say that a title isn't in the page's text and has its own tool, that ids and hashes are read and
   never asked for, and that a change is only ever proposed.
3. **A call written as text** is found anywhere in an answer: a JSON object naming a tool that was offered, with `arguments`,
   `parameters` or `input`, in any order, whole or cut short; a known marker followed by an offered tool's name; or a marker
   opening the answer. It is never run. Beside real calls, which run as before, it is only dropped.
   - The provider ends such a turn with the stop `written` instead of an error, so its usage is known.
   - Text from the first `{`, code fence or marker on is held back until the turn ends, so the JSON isn't shown while
     it streams. An ordinary answer with a brace in it arrives from there on in one piece, and
     what was held is passed on if the stream breaks off.
   - Chat drops the round's words and tells the model once, inside the same answer and the same limits (time, spending,
     calls), to use the tools. If it does it again, the answer ends with "This model wrote out a step instead of taking
     it, so nothing was changed. …", which says that an admin can choose another model;
     or, when the answer had already proposed something, that what it proposed can still be applied.
   - Only offered tools' names count, so JSON someone asked for is nearly always an answer. One that
     quotes a call of a tool with the same name as ours (`search`, say) is refused wrongly.
4. **"This answer didn't propose or make any changes."** shows under the latest answer when it finished without a proposal. It is read from what the
   server sent, not from the model's words, so it is always true.

## Not done

- Anything for a tab still running the older app: until it reloads, a new title's card there says only "A change".
- Running the call that was written: text isn't a call, and may be quoted from a page.
- Looking for claims in the answer's words: it would be wrong in some languages and on some days.
