# 0135: An unread mention follows the page

- Status: accepted
- Date: 2026-12-23
- Changes: what a page mention's notification says after it's made ([0066](0066-mentions-and-inbox.md), "Looking for mentions when a page is quiet"; [m5-comments](../design/m5-comments.md), "Mentions in page bodies")

## Context

The page service looks for mentions two seconds after the last change, or every 15 while typing goes on. A notification kept the line as it stood at that look. Someone who mentions a person and then thinks for a moment has sent half a sentence, to the inbox and, ten minutes later, to email and Slack. Text taken out of the page also stayed in the inbox, which decision 0066 had ruled out for comments.

Two more faults came from the same place. The editor's binding reuses a paragraph's element when it is split, giving it the new block's id, so pressing Enter before a mention left its notification opening the wrong block. And it reuses a mention's item when another person is put in its place: the first person's notification stayed, and the second was never told.

## Decision

- **An unread page mention's notification follows the page.** At each look its excerpt becomes the text around the mention now, with names as its reader may know them. Nothing else about it changes: not who it is from, when they were told, or that it is unread. Nobody is told again.
- **It goes where the mention goes**, and moving isn't news (0066). The editor reuses items across blocks, so an item alone doesn't say which mention it is. For each person, in this order: a block that still says what the notification says keeps it; otherwise a block that mentioned them keeps as many mentions as it had; then a notification goes with its own item to a block that mentions them more than it did, or to a line that says what it says, or to one written by its author, its reader or the server. Whatever went and is left over is matched with new mentions in the page's order, as before. If the block it goes to already has an unread one for the person, there is one, not two.
- **Someone else's mention in another block never takes its place.** It is told as theirs, even if the one the notification was about went in the same look. In the notification's own block, theirs counts as an edit of the line.
- **Once its mention goes, it quotes nothing.** When the last mention of someone goes, their unread notifications go, as before. While the page still mentions them elsewhere, the notification stays without its text. Deleting it would tell them again, by email too, of a line that an undo brings back. If someone else then mentions them in that block, theirs replaces it. An email or Slack message sent meanwhile names who and where, with no text.
- **One that was read is left as it was.** It is the person's record of what they were told. When something has changed, what it says is still used to tell a line they know from a new one. Marked unread again, it follows again if its mention is still in its block; if the mention had gone, it stays as it was.
- **What was emailed or sent to Slack stays sent**, and isn't sent again. The inbox still follows the page for it while it is unread: leaving the inbox out of date because an email went would help nobody.
- **A block that mentions someone on two lines** keeps the line the notification already quotes while that line is there, and otherwise takes the first.
- **Another person put in a mention's place is a new mention**, credited to whoever last made the item one of that person, not to whoever wrote it first.
- **A look that finds nothing to do still takes no lock and writes nothing.** It reads the page's unread mentions, only on a page that has mentions, and words each line once a reader. With 500 unread mentions on one page, or 5,000 mentions of someone in one paragraph, that takes about 10 ms.
- **The page is read once, when the look begins**, lines included, so a change made while the look waits for the database can't leave half of one or the other in a notification.
- **A look gives way to anyone holding a notification it would change**, such as a person marking theirs read: after half a second it stores nothing and looks again after a quiet spell. That is less than Postgres waits before it breaks a deadlock, so it's never someone's upload that fails. One it wouldn't change is never waited for, so a new mention of someone else is told. A page that closes with a look still due keeps its log, and is looked at when it's next opened.

## Consequences

- An excerpt names whoever mentioned the person, but others may since have edited the line. That was already so for edits made before the look.
- Editing a line with an unread mention in it sends its reader one small row at each look.
- A look that comes from an edit elsewhere on the page also picks up a changed name.
- Notifications whose mentions had gone, with others left on the page, before this was deployed keep their old text until they're read.
- A line that someone else both moves and rewrites in one look is told again, as theirs. Before, it was theirs in all but name.
- When the editor reuses an old mention's item for a new one, the new one may not be told, since nothing says who wrote it. It takes a paste over several blocks, or a line dragged past one written a moment before. That was so before. In random edits through the editor's binding it is somewhat rarer now, and being told twice of a line is about a third as common.
- The words can still be behind by up to 15 seconds, and email or Slack send what the inbox says at that moment.
