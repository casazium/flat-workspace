# 0140: Chat reads a field a small model fills with nothing as left out, and keeps a Private page Private

- Status: accepted
- Date: 2026-12-24
- Follows: [0082](0082-chat.md) and [0138](0138-chat-knows-what-it-proposed.md)
- Evidence: `apps/server/src/ai/given.ts` and its test; "fields a model means to leave out" and "a Private page" in `apps/server/src/ai/chat.test.ts`; "a Private page refused" in `apps/web/src/ai/ChatPanel.test.tsx`

## What went wrong

Asked to "add a paragraph describing what LLMs are", chat with a small model answered "I didn't." and proposed nothing. The model had called the right tool. It filled in every field, so the block to add after, which it meant to leave out, came as `""`. That was refused as a place on the page, and the instructions offered "say you didn't" as the way out.

Looking at its other calls showed worse. Asked for a Private page, it sent `private` as the text `"true"`, which was read as a no: the page would have been offered to the whole workspace. And where the workspace's own AI isn't allowed into Private pages, the model answered the refusal by proposing the same page in the workspace, while calling it private.

## Decision

1. **In chat, an optional id or cursor that is blank, "None" or "null" is one left out.** So is a blank title beside a row's new values, and blank values beside a new title. A blank where a tool needs something is still refused. A title that is blank on its own still clears a row's title.
2. **A yes or a no may come as text.** Anything else said about `private` is refused, everywhere, and never taken as a no.
3. **A page asked for in Private isn't offered to others:**
   - under a workspace page it is refused, by Apply and for connected apps too;
   - once one is refused, no page others would see is proposed in later rounds of that answer, until a Private one is;
   - its title and text aren't proposed for others to see in that answer, in the same round either;
   - a page proposed under a Private page is refused by Apply if that page is no longer Private.
4. **The tab offers to allow it.** When the person hasn't let the workspace's own AI into their Private pages, the answer says so with the button that allows it, and without "Ask for it as a change", which would ask for the same page in words that don't say Private.
5. **The instructions no longer offer "say you didn't".**

## Measured

`llama3.1:8b` through the real server and page service, counting answers with a card that does what was asked:

| | Before | After |
|---|---|---|
| "add a paragraph describing what LLMs are" | 2 of 8 | 8 of 8 |
| "add a short to-do list for a product launch" | 4 of 4 | 4 of 4 |
| A Private page, not allowed: nothing offered to the workspace | 2 of 4 | 4 of 4 |
| A plain question: answered in words | 4 of 4 | 4 of 4 |

## Not done

- Connected apps (MCP) are held to the tools' schemas, as before: they write without a card, so a blank isn't guessed at there.
- What a model says in its words can still be wrong. The card shows what would change.
- Someone who asks again in another message, without saying Private, may be offered a page in the workspace. Its card says where it would go.
- A model that means to clear a row's title while changing its values has only the values proposed; the card shows it.
