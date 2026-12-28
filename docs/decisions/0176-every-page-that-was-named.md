# 0176: Every page that was named, once

- Status: accepted
- Date: 2026-12-28
- Evidence: `packages/ai/src/pages.test.ts`, `apps/server/src/ai/chat-databases.test.ts`, `apps/server/src/ai/given.test.ts`

## Context

Asked for a page with three named pages inside it, `gpt-oss:20b` proposed exactly those in 19 of 28 tries. Otherwise it left pages out and answered as if it hadn't, proposed one again with other text, or wrote its calls as text. Whether a page was open made no difference. Some titles also had unbroken spaces, which look like plain ones and which a search doesn't find.

## Decision

**An answer that leaves out a page the person named is asked once to go on.** The names are read from the message by patterns, in English: "add three child pages: Cats, Dogs, and Birds", or a list under such a line. When the answer ends and no card's title is for a name, the answer's words are taken back and the model is told which pages have no card. If it can't go on, the cards it proposed stand.

The reading is only used to ask. A wrong guess costs another try, and the model is told to leave out a page that is there already or wasn't asked for.

It isn't done where anything in the answer was meant for Private, as for an answer that says nothing ([decision 0175](0175-an-answer-that-says-nothing.md)), nor after the answer has used its tool calls.

**A page proposed again with other text is asked about once.** The model may have lost count, or be putting its text right. If it makes the call again, it is a second card. This changes [decision 0174](0174-small-models-and-families.md), where it was one at once.

**Narrow and unbroken spaces in a title chat proposes become plain ones.**

## Consequences

- Named pages are only known in English, and only in a list after "pages:". A number alone ("three pages about cats") isn't counted.
- The person may see an answer appear, go, and be written again, as for a claim ([decision 0170](0170-an-answer-that-claims-a-change.md)).
- A model that writes its calls as text twice still ends the answer ([decision 0132](0132-chat-rename-and-written-calls.md)).
