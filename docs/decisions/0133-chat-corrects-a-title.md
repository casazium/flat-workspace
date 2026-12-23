# 0133: Chat reads the title its card offers, and corrects it once

Date: 2026-12-23. Status: accepted.

## What went wrong

Asked to rename a page to "Olu's Homepage", a small model on the workspace's own AI service proposed "Olu", then said
that the page had been renamed to "Olu's Homepage". The title had been cut at the apostrophe before the call reached us:
our reading of calls keeps quotes, apostrophes and other scripts whole. We can't mend what a model or its server drops,
but two things here were ours:

- The model was told only that its proposal was shown, and not to propose again. It never read the title on the card.
- The card said nothing against the claim beside it that the change was made.

## Decision

1. **The result of `rename_page` in chat gives the card's title** (`card: {from, to}`). The system prompt says what it is
   for: when the person gave the title's words and the card lacks some, call again, once, with the whole title; when they
   left the wording to the model, keep the first. The rule is there and not in the result, because results are marked as
   the workspace's content, never instructions.
2. **A page has one card at a time in an answer.** Another title for it is sent as a proposal with `replaces`, the first
   one's id. The same title again makes no new card, unless the page was renamed meanwhile and Apply would refuse the old one.
3. **One correction for each page in an answer.** A third title is refused, so that a model which can't get it right
   stops; the person still sees the card, and can ask again. Titles sent together in one round don't use up the
   correction, since the model hadn't yet read what a card said.
4. **A new title waits for the end of its answer.** Until then it may be replaced, and the log scrolls as cards come, so
   the new card's Apply can land just where the old one's was. Its buttons are disabled till the answer is finished,
   stopped or broken off. So the replaced card was never applied or discarded, and no button that has the focus goes away.
   Other changes, which nothing replaces, can be applied at once as before.
5. **The replaced card stays where it was**, without buttons, saying "Replaced by a newer one below."
6. **A waiting card says "Nothing changes until you press Apply."**, for every kind of proposal. (A new title
   whose answer is still being written says "Nothing has changed. You can apply this once the answer is finished.") A failed Apply doesn't
   say it: the change may have been made and only the reply lost.

## Consequences

- Two titles proposed for one page as alternatives end as one card: the later. Alternatives belong in the answer's words.
- A tab still running the older app ignores `replaces` and shows both cards. Applying one makes the other say that the page changed.
- It helps only a model that reads its results. The card, which shows exactly what Apply does, stays the thing to trust.

## Not done

- Comparing the title with the person's words ourselves: they may ask for a title without saying it ("something shorter").
- The same for new pages, rows and text, where a second call is often a second change, not a correction.
