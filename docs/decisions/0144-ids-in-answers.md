# 0144: Chat answers show page titles, not ids, and bold as bold

- Status: accepted
- Date: 2026-12-24
- Follows: [0082](0082-chat.md), whose "Answers are plain text" this changes in one way: bold
- Evidence: `apps/web/src/ai/answer.test.tsx`; "titles for ids in answers" and "an id still being written" in `apps/web/src/ai/ChatPanel.test.tsx`; "an answer that names things by id" in `apps/web/e2e/chat.spec.ts`

## What went wrong

The model works with ids: it is given the open page's, and told each proposal's. `gpt-oss:20b` wrote both in its answers, and marked a title with `**` though it is asked for plain text. The person saw `(p_…)`, `(pr_…)` and the stars.

## Decision

The panel cleans the words as it shows them (`apps/web/src/ai/answer.tsx`), whichever model wrote them:

- **A page's id is shown as its title, a link to the page.** The title is the one the app has now, else the one told by a page read or a card in this conversation. Where the title already stands just before an id in brackets, it isn't said again.
- **An id in brackets of a page the app doesn't know is left out.** Outside brackets it stays, since taking it out could leave a sentence that means something else.
- **A proposal's id is left out** in brackets or after the word "proposal"; its card is just below. Anywhere else it becomes "the card below", so the sentence still says something, or "the proposal" where that card isn't under this answer. ("The proposal is the proposal" was seen on staging the same day.) "The proposal ID is …", "Proposal ID: …" and "(ID: …, below)" lose the "ID"; other ways of saying it keep it. Two proposals in one answer both read "the card below".
- **`**bold**` is bold,** but not in code, sums or patterns for files (`**/*.ts`). Italics and lists of stars are shown too since [0194](0194-italics-and-lists-in-answers.md). Nothing else of Markdown is rendered: no headings, images, code or links to elsewhere, for the reasons in 0082.
- **A narrow space is as wide as any other** (added 2026-12-27). Some models write thin and narrow unbroken spaces, which can't be seen at the size of an answer: "the total is5,628,000". One between two digits stays, as it may hold a number together ([0169](0169-totals-written-as-the-table-writes-them.md)), and so does code. After a number or before a mark the line still doesn't break.
- **While the answer is being written,** an id, a page link or a mark cut short at the end waits for the rest. A name with two stars that isn't bold, as `**kwargs`, may look bold until the answer is done.

What goes back to the model with the next question is what it wrote, ids included: it uses them.

## Alternatives considered

- **Asking the model not to write ids or marks.** It is already asked for plain text and links by title. A longer prompt also made the small model worse at other requests (0142).
- **Cleaning on the server.** The app has the titles as they are now, and the server would have to hold words back while they stream.
- **A Markdown library.** A new dependency, for one mark, that renders what 0082 keeps out.
