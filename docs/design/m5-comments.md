# M5 plan: comments, notifications and page history

Status: **approved (2026-12-11).** The product owner took the recommended answer to every question below. Milestone M5 of [proposal v3](../research/proposal-v3.md) ("Comments and notifications"), weeks 8–12, with page history from [the week-2 re-plan](replan-week-2.md). It builds on M1's page bodies and block ids ([m1-editor.md](m1-editor.md), decision 0007), M2's sync, permissions and revocation ([m2-sync.md](m2-sync.md)), M3's write path for rows ([m3-databases.md](m3-databases.md)) and M4's body replacement through the page service ([decision 0063](../decisions/0063-reimports.md)).

## Goal

A team discusses its pages where the text is: someone selects a sentence, comments on it, and the people they mention, or who are in the thread, hear about it in the app, by email and in Slack, and can answer from the page it's about. And when a page goes wrong, anyone who can edit it can look back at earlier versions and restore one, without losing what's there now.

**Acceptance (from the proposal):** threads; an inbox; email and Slack for mentions and replies; page history restore. Plus the proposal's rules: comments are Postgres rows anchored to blocks, kept out of the Yjs document; history is expiring Yjs snapshots with garbage collection left on; mentions are derived by the server, never taken from a client's claim.

## What already exists

- **Block ids.** Every block in our schema has an `id`, given by an editor plugin and renewed on split and paste; the update gate refuses duplicates (M1, step 7). They were made stable for comments.
- **Mentions** in page bodies: an inline `mention` node with `kind` (`user`, `page`, `date`) and `targetId`, and the `@` menu (`MentionMenu.tsx`). Nothing tells anyone they were mentioned.
- **History snapshots.** `apps/sync` compacts each page's update log and, at most every 10 minutes of editing, keeps the compacted state in `page_bodies.page_history`, expiring after 30 days (`store.ts`, `compact`; repairs are kept the same way, marked `repaired`). Nothing reads them except tests: there is no list, preview or restore.
- **Body replacement through the page service** (M4 PR 4): the server connects to `apps/sync` as the member, with a token for one page and one minute, and replaces a body in one update, which open editors receive live. Restoring a version is the same operation.
- **Rows sync and writes**: PowerSync streams in `powersync/sync-config.yaml` (members by workspace, guests by their own rows, Private pages by owner), and changes go up through `/api/upload`, checked by `packages/access` and applied by `applyChange`. Comments use both, as database rows did in M3.
- **Revocation**: access changes send `fw_access` notices; the page service closes connections that lost access; rows leave devices when their stream stops matching.
- **Mail**: `apps/server/src/mail.ts` sends sign-in codes through Postmark's HTTP API with `fetch`, with file and memory transports for development and tests. Its header already says `packages/notify` will wrap it.
- **Not there yet**: a `comment` share level (M2 deferred it here), who wrote each update (the log has no author), `packages/notify`, any Slack code.

## Scope

In M5:

- **Comment threads** on a text range or a whole block, in any page or database row's page: write, reply, edit and delete your own, resolve and reopen, with mentions in comments. A side panel lists a page's threads, open and resolved; highlights in the text open them.
- **A `comment` share level** between view and edit (question 1).
- **Notifications**: for mentions in a page or a comment, replies in a thread you're in, and new threads on a page you created (question 3); an inbox in the app, live, with unread counts, mark read, and links to the exact block or thread.
- **Email** for those notifications, batched and sent only if still unread, with per-person settings and one-click unsubscribe (question 4).
- **Slack** direct messages for the same, through a Slack app a workspace admin installs (question 5). First in the re-plan's cut order: if M5 runs late, Slack moves after the beta and email stays.
- **Page history**: a list of a page's versions with who edited in each, a read-only preview with changed blocks marked, and restore (question 6).
- **`packages/notify`**: who to tell about what, notification text, email and Slack message bodies, batching rules. Pure functions with no UI or database imports, as CLAUDE.md asks; `apps/server` runs it.

Not in M5: reactions; suggested edits; following a page to hear about every change; a daily digest; comments on database cells (a row's page can be commented); history of database cells and properties (rows are Postgres rows; their bodies get history); named versions; comment import or export; notifications for anything but comments and mentions (shares, invites and imports keep their own mail or screens); Microsoft Teams.

## Design

### Comments: storage

Migration 0021. Two tables, each carrying its page's workspace and section, as M3's tables do, so every sync query filters on its own columns (decision 0044's limits):

- **`app.comment_thread`**: `id`, `page_id`, `workspace_id`, `scope`, `owner_id`, `owner_removed`, the anchor (below), `resolved_at`, `resolved_by`, `created_by`, `created_at`.
- **`app.comment`**: `id`, `thread_id`, the same page and section columns, `author_id`, `body` (JSON in a small schema of our own: paragraphs, text with bold, italic, code, links and mentions; checked on the server with `parseDoc` against `commentSchema` in `packages/editor`), `edited_at`, `deleted_at`, `created_at`. At most 10,000 characters; 500 comments per thread.

Moving a page into or out of Private, trashing it and deleting it for good update or remove its threads in the same transaction as the page, as for databases.

### Anchors

A thread is anchored to a block id and, for a text range, two Yjs relative positions (`Y.RelativePosition`, encoded) in that block's text. Relative positions follow concurrent edits without the comment being in the document, which keeps comments out of history and out of the Yjs document, as the proposal asks. The thread also keeps the quoted text at the time it was made.

- The editor turns anchors into decorations: highlighted text, or a mark in the margin for a whole block.
- **Text deleted:** the range collapses; the thread stays, listed under "On text that was removed", with its quote.
- **Block deleted:** the same, by block id. If it comes back (undo, or a version restored), the thread finds it again.
- **Block ids renamed by a repair** (decision 0007's follow-up): the repair note records old and new ids, and the page service moves threads' block ids with it.

### Comments: sync and writes

- **Members**: a query per table on the member stream, by workspace and `scope = 'workspace'`, as rows are.
- **Private pages**: on the owner's stream, by owner, as Private databases are.
- **Guests**: guests' pages come from `guest_page`, one bucket per guest, because a query per shared page would stop a guest at 1,000 pages. Comments follow the same pattern: the server keeps `app.guest_comment` and `app.guest_comment_thread`, a copy of each thread and comment on a page a guest can see, keyed by guest, maintained in the same transaction as the comment or share change (`packages/access`'s guest code, which already does this for pages). Pages have few guests, so the copies are small; the cap per guest stays `MAX_PAGES_PER_GUEST`.
- **Read-only links** show no comments (M2's promise).
- **Writes** go up through `/api/upload` like rows: new thread, new comment, edit, delete, resolve, reopen. `packages/access` checks each: comment needs the `comment` level or more; editing or deleting a comment is its author's, and owners and admins may delete any; resolving is anyone's who can comment. Offline comments queue and upload later, as row edits do.

### The `comment` level

`page_share.level` and `guest_page.level` gain `comment` (between `view` and `edit`): see the page and its comments, write comments, no editing. The share dialog offers it for guests. Members can always comment on workspace pages. The page service treats `comment` as view-only.

### Mentions in page bodies

The page service already reads every update at the gate. It learns who wrote what:

- Each connection's Yjs client id is bound to its user (the context already holds `clientId`); the gate refuses an update that writes items under a client id bound to someone else on that page, so authorship can't be claimed falsely. (Built differently: items are credited to whoever sent them, since a client may have to send back text others wrote; [decision 0066](../decisions/0066-mentions-and-inbox.md).)
- `page_update` gains `author_id` (migration 0022), so history can say who edited.
- After a page has been quiet for 2 seconds, the page service compares the page's user mentions with those it last recorded (`app.page_mention`: page, block, mentioned user, item id, author), and records new ones with their author, found from the mention node's Yjs item. A removed mention is deleted. Doing this when idle, not per keystroke, keeps the cost off typing on long pages. An unread notification's text and block are brought up to date at the same look ([decision 0135](../decisions/0135-an-unread-mention-follows-the-page.md)).
- A new mention of someone who can read the page makes a notification. Someone who can't read it isn't told anything, and the author sees "Ben can't see this page", with Share for those who may share (question 7).

### Notifications

- **`app.notification`**: `id`, `user_id` (the recipient), `workspace_id`, `page_id`, `kind` (`mention`, `comment_mention`, `reply`, `new_thread`), the thread or block it points at, `actor_id`, a short excerpt (at most 300 characters), `created_at`, `read_at`, `emailed_at`, `slacked_at`. Synced on the recipient's own stream, one bucket per person, so the inbox is live and works offline. Marking read goes through `/api/upload`.
- **Who** (`packages/notify`, `recipients(event, …)`): for a comment, everyone mentioned in it, everyone in its thread (its starter, everyone who replied, everyone mentioned in it), and for a new thread, the page's creator. Never the actor. One notification per person per event, the strongest kind. Only people who can read the page at that moment.
- **Losing access**: when a person loses access to a page (removal, share revoked, page moved into someone's Private section), their notifications about it are deleted in the same transaction, so excerpts don't stay on their device; email or Slack not yet sent are dropped.
- **The inbox**: a bell in the sidebar with the unread count; a list grouped by page, newest first, each line naming who, what and where; opening one goes to the page and scrolls to the block or opens the thread; mark one or all read. Read on one device is read everywhere.

### Email

- A delivery runner in `apps/server` (leased, like import jobs, so two servers don't both send) looks every minute for notifications older than 10 minutes, unread, not emailed, for people whose email is on.
- One email per person per run, grouping everything due, with each item's excerpt and a link to it. Text and HTML parts; the HTML is generated from escaped text, never from comment markup.
- Settings per person per workspace: email on or off (on by default), on the inbox's settings menu. Every email has a one-click unsubscribe link (RFC 8058's `List-Unsubscribe` and `List-Unsubscribe-Post` headers) signed for that person and workspace, which needs no sign-in.
- Sent through Postmark from `packages/notify`'s message, on a message stream of its own, so notification mail can't hold up sign-in codes. Failures retry with backoff for a day, then give up and stay in the inbox.

### Slack

- A workspace owner or admin connects Slack in the workspace's settings: Slack's OAuth v2 flow with the scopes `chat:write`, `im:write`, `users:read` and `users:read.email`. The bot token is stored encrypted (AES-256-GCM with a key from the environment) in `app.slack_install`; disconnecting deletes it and calls Slack's revoke.
- Each person is matched to a Slack user by their verified email when they first have something to send, and can turn Slack off. A person with no match gets nothing there.
- The same runner sends a direct message per notification, after the same 10 minutes unread, with the excerpt and a link. Slack's Web API is called with `fetch`; there is no SDK.
- Registering the Slack app (name, icon, redirect URL) is the product owner's job, on their Slack account; staging and production need its client id and secret.

### Page history

- **Versions** are the snapshots the page service already keeps: every 10 minutes of editing, 30 days. Each also records who edited since the one before it, from `page_update.author_id`. A restore, a re-import replacing a body and a repair each keep the state before them as a version, labelled.
- **List**: `GET /api/pages/:id/history` (anyone who can edit the page; question 6) returns versions with times, labels and authors, never the bodies of other pages.
- **Preview**: `GET /api/pages/:id/history/:version` returns the version as our document JSON. The page shows it read-only beside the current one, with changed, added and removed blocks marked by a diff over block ids and text (ours, in `packages/editor`). y-prosemirror's snapshot view needs garbage collection off, which the proposal rules out; a version here is a whole document, so it doesn't need it.
- **Restore**: the server replaces the body through the page service, as M4's re-import does: one update, live in open editors, undoable by restoring again, with the state before kept as a version. The title is restored too. Comments stay, and find their blocks again where the restored version has them.
- Retention stays 30 days for every workspace until billing (M7) sets it by plan (Starter 30 days, Team 1 year), as a per-workspace setting the expiry job reads.

### Permissions, summed up

| Who | Comments | History |
| --- | --- | --- |
| Owner, admin | Read, write, resolve, delete any | View and restore |
| Member | Read, write, resolve, delete their own | View and restore on pages they can edit |
| Guest with edit | Read, write, resolve, delete their own | View and restore |
| Guest with comment | Read, write, resolve, delete their own | No |
| Guest with view | Read | No |
| Read-only link | No | No |

Every check is on the server. Revocation removes threads, comments and notifications from the device as rows do.

### Performance

- A page with 200 threads opens with its highlights in under 50 ms more than without (decorations are computed once per load and mapped through edits).
- A mention reaches the recipient's inbox in under 5 seconds (2 seconds idle, then a write and a sync).
- Notification and comment rows don't churn buckets: one row each, written once, then marked read. M3's compaction covers the rest.

## Pull requests

1. **Comments** (built: [decision 0065](../decisions/0065-comments.md); repairs keep a duplicated id on the first block, so threads needn't move). Migration 0021 (threads, comments, the `comment` level, guest copies), sync streams, writes and checks in `packages/access` and `/api/upload`, `commentSchema`, anchors and decorations in the editor, the side panel, resolve, edit and delete, Private and trash moves, repairs moving block ids. End-to-end tests in Chromium and WebKit: two members commenting live, a guest with comment level, revocation taking comments away, offline comments.
2. **Mentions and the inbox** (built: [decision 0066](../decisions/0066-mentions-and-inbox.md); an item is credited to whoever sent it, rather than refused under another person's client id). `packages/notify` (recipients, kinds, excerpts), the page service's client-id binding, authors on updates and idle mention scanning, `app.notification` and its stream, access loss deleting notifications, the inbox. Property tests: no one is told about a page they can't read; one notification per person per event.
3. **Email** (built: [decision 0067](../decisions/0067-notification-email.md); what was emailed is kept per person and workspace rather than on each notification, and none is sent until its Postmark stream is set). The delivery runner and its lease, batching, Postmark's notification stream, settings and one-click unsubscribe, text and HTML from escaped text. Tests with the memory transport and a fake clock: unread for 10 minutes sends once, read first sends nothing, access lost before sending sends nothing.
4. **Page history** (built: [decision 0068](../decisions/0068-page-history.md); versions have ids of their own in addresses, and the page service keeps the version before a restore or re-import in the same transaction as the change). The versions list with authors, preview with block diff, restore through the page service, versions before restores, re-imports and repairs, the retention setting. End-to-end: restore while another member has the page open.
5. **Slack, and acceptance** (built: [decision 0069](../decisions/0069-slack.md) and [the acceptance list](m5-acceptance.md); one message with everything unread rather than one per notification, no `im:write`, and people are looked up each time rather than matched once). OAuth install, encrypted token, matching by email, direct messages, disconnect; the acceptance list, demo script, security page (what leaves the workspace in email and Slack, tokens, unsubscribe), decision records and timings.

Each PR leaves the app working; 3, 4 and 5 don't depend on each other once 2 is in.

## Risks

- **Anchors on text that's rewritten.** Relative positions survive concurrent edits but not a paragraph retyped from scratch. The "on removed text" list keeps those threads visible with their quotes; nothing is silently lost.
- **Excerpts leave the workspace** in email and Slack. Each is at most 300 characters, only for people who can read the page when it's sent, and the security page says so. Question 4 asks whether to include them.
- **Guest copies** double-write comments for guests. They're written in one transaction with the comment, and a property test holds the copies equal to what each guest may read.
- **Mention scanning on long pages**: walking a 5,000-block page after each quiet spell. Measured in PR 2 against M1's 5,000-block page; if slow, only blocks changed since the last scan are walked.
- **Slack's review**: a Slack app used by other companies' workspaces needs Slack's review before it's listed, but an unlisted app installed by link works for partners. Slack is first to cut.
- **Mail reputation**: notification mail is sent from the same domain as sign-in codes. A separate Postmark stream keeps a spike in one from delaying the other.

## Questions for the product owner

Answered 2026-12-11: the recommendation, in all seven.

1. **A `comment` share level.** Recommended: yes, between view and edit, offered for guests; members can always comment. Alternative: anyone who can view can comment (simpler, but a view-only guest could then write on a client's page).
2. **What guests see.** Recommended: guests see every thread on pages shared with them, as members do. Alternative: internal threads members can mark hidden from guests (more to build and to get wrong; after the beta if partners ask).
3. **What makes a notification.** Recommended: being mentioned in a page or a comment, a reply in a thread you started, replied to or were mentioned in, and a new thread on a page you created. Alternatives: only mentions and replies; or following pages to hear about every edit (after the beta).
4. **Email timing and content.** Recommended: after 10 minutes if still unread in the app, grouped per person, with an excerpt of up to 300 characters, on by default with one-click unsubscribe. Alternatives: at once; a daily digest; no excerpts (just "Ben mentioned you on Roadmap").
5. **Slack.** Recommended: direct messages through our Slack app, installed by a workspace admin, people matched by verified email, on by default once matched. It needs you to register the Slack app. Alternatives: posts to one channel per workspace through an incoming webhook (no personal messages); or move Slack after the beta now (the re-plan's first cut).
6. **Who sees history.** Recommended: anyone who can edit a page can view and restore its versions; 30 days for everyone until plans set it in M7. Alternative: viewers see history too (they could see text removed from a page they can only view, which may have been removed on purpose).
7. **Mentioning someone who can't see the page.** Recommended: they aren't told, and the author sees a warning with Share, so sharing stays a choice of its own. Alternative: picking them in the `@` menu asks at once whether to share the page with them.
