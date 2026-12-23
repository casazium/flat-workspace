# 0066: Mentions, notifications and the inbox

- Status: accepted
- Date: 2026-12-12
- Evidence: `packages/notify/src/index.ts`; `packages/db/migrations/0022_notifications.sql`; `powersync/sync-config.yaml`; `apps/sync/src/authors.ts`, `mentions.ts`, `server.ts`, `store.ts`, `writer.ts`; `apps/server/src/upload/notifications.ts`; `packages/editor/src/comment.ts`; `apps/web/src/rows/notifications.ts`, `workspace/Inbox.tsx`, `CantSee.tsx`, `commentDraft.ts`, `target.ts`; `apps/web/e2e/inbox.spec.ts`
- Plan: [M5](../design/m5-comments.md), PR 2 of 5 (mentions and the inbox)

## Context

People should hear when someone mentions them in a page or a comment, replies in a thread they're in, or starts a thread on a page they made (the plan's question 3), and never about a page they can't read (question 7). Comments are rows, so the server sees each one. A mention in a page's text is inside a Yjs document that only the page service reads, and a Yjs item names the client it was made on, not a person.

## Decision

- **One package decides who.** `packages/notify` has `recipients(event, canRead)`: one notification a person an event, the strongest kind, never the actor, only people who can read the page. `apps/server` calls it for comments and `apps/sync` for pages. It has no UI, database or framework imports.
- **Authorship is who sent an item.** The page service records, for each Yjs client of a page, whose connection sent its items and from which clock (`page_bodies.page_author`), in the transaction that stores the update, and each stored update names its sender (`page_update.author_id`). Updates from different people are no longer merged into one row.
  - This differs from the plan, which would have refused an update written under a client id bound to someone else. A client legitimately sends other people's items: after a server crash, whoever still holds the text sends it back, and refusing that would lose it. Crediting the sender gives the same protection, since nobody can write as someone else: they are credited themselves.
  - After such a crash, items the server never stored are credited to whoever sends them back. That is rare, and a mention among them would name the wrong person.
- **Looking for mentions when a page is quiet.** Two seconds after the last change (at most 15 while typing goes on), once everything is stored, the service compares the page's mentions with `app.page_mention` and tells people newly mentioned. It also looks as a page closes, and on opening a page whose last holder stopped before it could. Finding the mentions of a 5,000-block page takes about 3 ms, and a look that finds no difference takes no lock.
  - A mention that was moved or rewritten isn't news: a new item is matched with one for the same person that went at the same time. A block that mentions someone twice makes one unread notification. When the last mention of someone goes, so do their unread notifications of it. (Since [0135](0135-an-unread-mention-follows-the-page.md) an unread one follows its mention: the text around it, the block it's in, and whether it's there at all.)
  - Mentions written before this PR have no known author, so they are recorded and nobody is told.
- **Comments notify in the upload's transaction.** An edit tells only the people it adds, and rewrites the excerpt others were sent, so text taken out of a comment doesn't stay in an inbox. A person told of a reply and then named in it by an edit has that one notification become the mention, unread again.
- **Losing access deletes notifications in the same transaction**, by deferred triggers, so no writer can forget: a share removed, a person removed or made a guest, a page moved. `app.sees_page` repeats the read rules in SQL, and a test holds it equal to `packages/access`. Telling someone and revoking them can't cross: an upload holds the workspace's access lock, and the page service takes it shared.
- **Guests**: not told of comments on a shared database's rows, whose threads they don't get (decision 0065). An excerpt names another guest as "someone", as elsewhere (M2, decision 7). A page mentioned in an excerpt is "a page", since the reader may not be able to see it.
- **The inbox is rows.** `app.notification` syncs on the recipient's own stream, so it is live and works offline. A device may only mark its own notifications read or unread; marking one that has gone is no error. Notifications are deleted after 90 days.
- **Opening one** goes to `/p/<page>#thread=<id>` or `#block=<id>`, an address PR 3's email can use too.
- **Mentions in comments** are picked from the "@" list, never recognized from a typed name, so two people of one name are told apart. The text box stays plain text, with the mentions tracked as stretches of it.
- **The author is warned** when someone they mention isn't told, with Share where they may share the page. The device works this out from its rows. Guests get no warning: their devices aren't sent who else a page is shared with.

## Consequences

- Sharing a page after mentioning someone on it doesn't tell them of the earlier mention; the warning says to mention them again.
- An open page holds a small list of who wrote what, and a page's stored spans grow with the number of editing sessions, not of edits.
- The page service now writes to `app.notification` and reads memberships and shares, which it already did to check access.
- The page service's tests now bind to 127.0.0.1. Listening on every address, as they did, let another program on the machine hold the same port on 127.0.0.1, and a test's client then reached that program now and then.
