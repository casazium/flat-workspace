# 0176: Every page that was named, once

- Status: accepted
- Date: 2026-12-28
- Evidence: `packages/ai/src/pages.test.ts`, `apps/server/src/ai/chat-databases.test.ts`, `apps/server/src/ai/given.test.ts`

## Context

Asked for a page with three named pages inside it, `gpt-oss:20b` proposed exactly those in 19 of 28 tries. Otherwise it left pages out and answered as if it hadn't, proposed one again with other text, or wrote its calls as text. Whether a page was open made no difference. Some titles also had unbroken spaces, which look like plain ones and which a search doesn't find.

## Decision

**An answer that leaves out a page the person named is asked once to go on.** The names are read from the message by patterns, in English: "add three child pages: Cats, Dogs, and Birds", or a list under such a line. When the answer ends and some of those pages have no card, the model is told which. What it said and proposed stays, also if it can't go on: the answer then ends as it did.

The reading can be wrong, so it is only used to ask, and only where the answer proposed some of the named pages or one page they may go in, or wrote its calls out in words and made none. The model is told to leave out a page that is there already or wasn't asked for.

**It isn't done where anything may be Private**, since a model told to go on may write that where others see it: where the AI may see Private pages, where the person's words may ask for Private or aren't plainly English ([decision 0174](0174-small-models-and-families.md)), where the answer meant anything for Private, in a call or in its words, or made a call too broken to tell, or after the chat's first message, as an earlier answer may have used a Private page. A single `private` nobody asked for is a slip, as in decision 0174, and doesn't count. Nor when too few tool calls are left.

**A call that can't be read isn't taken for a Private one where nothing can be Private.** With nothing in the broken call to go by, the server took it for one, and refused pages the person had asked for. It still does where the AI may see Private pages or the person's words may ask for one, and always where the call says Private.

**A page proposed again with other text is asked about, and its next wording once more.** (Since [0185](0185-each-thing-once-and-filled-in.md) only where the person may want two.) After that the next is a card. The model may have lost count, or be putting its text right. If it makes the call again, it is a second card. A model that was putting its text right and doesn't make it again leaves the first card, which the person sees before applying it. This changes [decision 0174](0174-small-models-and-families.md), where it was one at once.

**Narrow and unbroken spaces in a title chat proposes become plain ones**, and in the name of the page it goes in.

## Consequences

- The check for Private leans towards silence: "Add three pages: Cats, Dogs, Birds" has too few plain English words to be asked about.
- "Team" counts as a hint of Private, but not in a page's name: "a page called Team handbook".
- Named pages are only known in English, and only in a list after "pages:". A number alone ("three pages about cats") isn't counted.
- A workspace on the hosted AI isn't covered, as that AI may see Private pages; nor is a follow-up in the same chat.
- A model that writes its calls as text twice still ends the answer ([decision 0132](0132-chat-rename-and-written-calls.md)).
