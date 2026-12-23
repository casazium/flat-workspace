# 0135: An unread mention follows the page

- Status: accepted
- Date: 2026-12-23
- Changes: what a page mention's notification says after it's made ([0066](0066-mentions-and-inbox.md), "Looking for mentions when a page is quiet"; [m5-comments](../design/m5-comments.md), "Mentions in page bodies")

## Context

The page service looks for mentions two seconds after the last change, or every 15 while typing goes on. A notification kept the line as it stood at that look. Someone who mentions a person and then thinks for a moment has sent half a sentence, to the inbox and, ten minutes later, to email and Slack. Text taken out of the page also stayed in the inbox, which decision 0066 had ruled out for comments.

Two more faults came from the same place. The editor's binding reuses a paragraph's element when it is split, giving it the new block's id, so pressing Enter before a mention left its notification opening the wrong block. And it reuses a mention's item when another person is put in its place: the first person's notification stayed, and the second was never told.

## Decision

- **An unread page mention's notification follows the page.** At each look its excerpt becomes the text around the mention now, with names as its reader may know them. Nothing else about it changes: not who it is from, when they were told, or that it is unread. Nobody is told again.
- **It goes where the mention goes**: with the same item to another block, or to a new item that took the place of one in the same look (0066's rule for what isn't news). Which new item took whose place is settled for each person in this order: one written again in its own block, one on a line that says what the notification says, then the page's order. So two people's lines moved together keep their own names. If the block it goes to already has an unread one for the person, there is one, not two.
- **Once its mention goes, it quotes nothing.** When the last mention of someone goes, their unread notifications go, as before. While the page still mentions them elsewhere, the notification stays without its text. Deleting it would tell them again, by email too, of a line that an undo brings back. If someone else then mentions them in that block, theirs replaces it.
- **One that was read is left as it was.** It is the person's record of what they were told, and following every notification of the last 90 days would cost more for little. Marked unread again, it follows again if its mention is still in its block; if the mention had gone, it stays as it was.
- **What was emailed or sent to Slack stays sent**, and isn't sent again. The inbox still follows the page for it while it is unread: leaving the inbox out of date because an email went would help nobody.
- **A block that mentions someone on two lines** keeps the line the notification already quotes while that line is there, and otherwise takes the first.
- **Another person put in a mention's place is a new mention**, credited to whoever last made the item one of that person, not to whoever wrote it first.
- **A look that finds nothing to do still takes no lock and writes nothing.** It reads the page's unread mentions, only on a page that has mentions, and words each line once a reader. With 500 unread mentions on one page, or 5,000 mentions of someone in one paragraph, that takes about 10 ms.
- **The page is read once, when the look begins**, lines included, so a change made while the look waits for the database can't leave half of one or the other in a notification.
- **A look gives way to anyone holding a notification**, such as a person marking theirs read: after half a second it stores nothing and looks again at the next quiet spell. That is less than Postgres waits before it breaks a deadlock, so it's never someone's upload that fails.

## Consequences

- An excerpt names whoever mentioned the person, but others may since have edited the line. That was already so for edits made before the look.
- Editing a line with an unread mention in it sends its reader one small row at each look.
- A look that comes from an edit elsewhere on the page also picks up a changed name.
- Notifications whose mentions had gone, with others left on the page, before this was deployed keep their old text until they're read.
- When lines are moved and rewritten in the same look, nothing says which was which, and the page's order may match a notification with another line that mentions the same person.
- The words can still be behind by up to 15 seconds, and email or Slack send what the inbox says at that moment.
