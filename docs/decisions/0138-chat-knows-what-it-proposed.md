# 0138: Chat is told what it proposed before, and text for a page goes in a call

- Status: accepted
- Date: 2026-12-24
- Follows: [0132](0132-chat-rename-and-written-calls.md) and [0133](0133-chat-corrects-a-title.md)
- Evidence: `packages/ai/src/earlier.ts` and its test; "earlier proposals" in `apps/server/src/ai/chat.test.ts` and `apps/web/src/ai/ChatPanel.test.tsx`

## What went wrong

Someone using chat with a small model on the workspace's own AI service renamed a page through a card. Asked next to add a paragraph, it wrote the paragraph as its answer, said "This page has been updated", and called no tool. There was no card, and nothing was added. The line under the answer that says so was small and grey.

- **Between answers the tab sent the words only.** The model read its last answer as "Nothing has changed yet. The person will be offered the title…", with no sign that it had called a tool, and could take the sentence for the way a change is made.
- **The instructions explained changing a block and renaming a page,** but not adding text, which is the commonest change of all.

## Decision

1. **The tab sends back what each earlier answer proposed,** and what became of it: waiting, being applied, applied, discarded, refused because the page changed, or failed. The server gives it to the model as the call it made and that call's result, before the answer's words.
   - The input is Apply's, turned back into the tool's own. Texts are cut at 1,000 characters and lists and a row's cells at 20; the model is told when something was cut, so it doesn't copy the short form. A proposal still over 6,000 characters is left out, as is a title that was corrected.
   - The latest 20 proposals go. They count toward the conversation's length limit and what a round may cost.
   - **A proposal for a page chat can't show the person now is left out:** one in the trash, no longer shared with them, or Private and not allowed to go to the workspace's own AI. That covers the page or row it changes, the page or database it adds to, and the page it made. Links inside its text aren't looked up, as they aren't in an answer's words.
   - Call ids are nine letters and digits, since some models' templates refuse any other form.
   - When a conversation is too long for a round, long tool results are left out first; what became of a proposal is a line, and stays.
   - The server still keeps nothing of a conversation. What the tab sends can only mislead the model about the person's own chat; Apply checks every change as before.
2. **The instructions say how text is added:** by `append_to_page`, with the text in the call, since words in an answer never reach the page.
3. **"This answer didn't propose or make any changes."** is as dark as the answer and set apart from it, with **Ask for it as a change** beside it, which asks the model to propose what it only wrote.

## Measured

With a 12-billion-parameter model on a laptop, eight tries each at "add a paragraph…" and "add a short to-do list…", counting tries that called a tool that changes the open page:

| | Before | After |
|---|---|---|
| The first message of a chat | 0 | 5, and 3 wrote the call as text, which chat asks for again (0132) |
| After a rename, as in the report | 8 | 8 |
| "Ask for it as a change", after an answer that only claimed one | not measured | 8 |
| A plain question: answered in words | not measured | 8 |

The model in the report isn't the one measured. With words only and the new instruction, the case after a rename fell to 4 of 8; with the proposals given back it was 8 of 8 both ways. A 20-billion-parameter model proposed every time, before and after.

## Not done

- Looking for a claim in the answer's words, as 0132 says.
- Running or proposing what was only written: the person asks for it, and the model makes the call.
- A model that ignores its tools still can't change a page. The line under its answer says so.
