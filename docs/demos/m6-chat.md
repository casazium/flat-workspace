# M6 demo: chat

The second part of M6: ask about the workspace in a panel beside the page, and apply the changes the answer proposes. You play **Olu** (owner) and **Mel** (member).

## Set up

As in the [inline assist demo](m6-inline-assist.md#set-up). On the stand-in (`AI_STANDIN=on`), the words in your message decide what it does: `[[read]]` reads the open page and cites it, `[[append]]` proposes a line at its end, `[[replace]]` proposes new text for its first block, `[[row]]` proposes a row in the open database, `[[rename]]` proposes a new title for the open page, `[[written]]` first writes that call as text, `[[stubborn]]` never stops writing it, `[[busy]]` is rate limited. Anything else is answered in capitals.

Put the workspace on Team, as there. Make a page **Plan** with a few lines and a database **Tasks**, and invite Mel as a member.

## Script

1. **Open chat.** As Mel, open **Plan** and choose **Chat** at the top of the sidebar. The panel opens beside the page and says the answers come from Claude, through the workspace's managed AI.
2. **Ask about the page.** Ask "What does this page say?" (with `[[read]]` on the stand-in). The panel shows that it is reading a page, then the answer, with **Read: Plan** under it. The link opens the page.
3. **A proposal.** Ask for a line at the end (`[[append]]`). A card shows **Add to “Plan”** and the line. As Olu, with Plan open, nothing has changed.
4. **Apply.** As Mel, choose **Apply**: the card says **Applied**, and the line appears for both. Plan's **History** shows a version made through chat, as Mel.
5. **The page changed.** Ask to rewrite the first line (`[[replace]]`). Before applying, type a word into that line. **Apply** says the page changed since the proposal, and nothing is written over. **Ask again** asks the model to read the page and propose again. (The stand-in answers that in capitals: ask again with `[[replace]]` for a fresh proposal.)
6. **Discard, new chat.** **Discard** takes a card's buttons away and says it was discarded; nothing changes. **New chat** clears the panel; the next question starts a new conversation.
7. **Rows.** Open **Tasks** and ask for a row (`[[row]]`): the card names the database and the row's title; **Apply** adds it.
8. **A new title.** Open **Plan** and ask to change its title (`[[rename]]`). The card says **Rename “Plan” to “Named by the stand-in”**; the title changes only on **Apply**. `[[written]]` ends the same way, and the call it wrote as text never shows. `[[misnamed]]` first offers **Named**; that card turns into **Replaced by a newer one below**, and the whole title is offered under it. A new title's buttons work once the answer is finished, and the card says so until then. After that, while a card waits, it says **Nothing changes until you press Apply**, whatever the answer's words claim.
9. **A model that can't use tools.** `[[stubborn]]` ends with a message that nothing was changed, never with raw JSON. An answer that proposes nothing says **This answer didn't propose or make any changes.** under it, unless it only answers a question. `[[boasts]]` claims a change it never proposed: the note says **Nothing was added or changed, whatever this answer says.** `[[claims]]` does too, until it is told, and then proposes it.
10. **Pages inside a page.** `[[family]]` proposes **Animals**, with **Cats** and **Dogs** inside it and **Kittens** inside Cats. The cards inside say which one to apply first. **Apply all 4 pages** on Animals makes them all, each in its place. Discard Animals instead, and the others offer to go at the top.
11. **What chat can't do.** Ask "right justify the numbers in the Cost column": under the answer it says what chat can change, with no button to ask again.
12. **Limits.** `[[busy]]` shows the provider's refusal in the panel and costs nothing.
13. **On a phone.** At 375 px, **Chat** opens a sheet over the page. **Close**, or Escape when no answer is being written, goes back, with the focus on the button for the page list. (While an answer is written, Escape stops it.)
14. **The month's limit.** As Olu, on **AI**, set this month's limit a little above what was spent. When answers pass 80%, then 100%, Olu's **Inbox** says so once for each; a limit so close that the next request is refused goes straight to the 100% notice, and opening one goes to the AI screen. Mel's inbox has neither.

## What to check

- `SELECT feature, state FROM app.ai_usage ORDER BY id` shows one `chat` row for each round of an answer (an answer that read a page has two).
- `SELECT percent FROM app.ai_notice` has one row for each level reached this month, whoever asked.
- Nothing about a conversation is stored on the server: closing the tab ends it.
