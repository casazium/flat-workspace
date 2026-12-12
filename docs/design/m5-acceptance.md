# M5 acceptance: which tests show each item

Each acceptance item from [the M5 plan](m5-comments.md), with the tests that show it. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit against all four services and Postgres in CI. Line numbers are where each test starts, as of M5 PR 5.

## Threads

- `apps/web/e2e/comments.spec.ts:42` two members comment on one page and see each other's threads, replies and resolves live; `:116` a comment written offline shows at once and arrives later.
- **Anchored to the text, outside the Yjs document:** `packages/editor/src/tiptap/comments.test.ts:73` a highlight stays on its words when another device edits before them; `:142` text deleted leaves the thread, with nothing highlighted; `:127` and finds its words again when they come back.
- **Writes are checked on the server:** `apps/server/src/upload/comments.test.ts:141` a guest who can only view is refused; `:163` only its author edits a comment, and only its author, an owner or an admin deletes it; `:186` malformed ones are refused.
- **The `comment` level:** `apps/web/e2e/comments.spec.ts:73` a guest with it comments on a page they can't edit; `:95` one who can only view reads, and loses the comments with the share.
- **Synced to who may read them:** `apps/server/src/powersync-comments.test.ts:111` members, and a Private page's to its owner alone; `:122` guests; `:137` nobody else.

## An inbox

- `apps/web/e2e/inbox.spec.ts:26` a mention in a page reaches its person, opens at its block, and reads as read on their other device; `:63` a comment's mention and a reply open their thread.
- **Who is told:** `packages/notify/src/index.test.ts:60` for any event: each person once, never the actor, only people who can read the page.
- **Mentions are derived by the server, not taken from a claim:** `apps/sync/src/mentions.test.ts:106` the page service finds them in the page; `:207` and names who sent them, whatever the client says.
- **Losing access takes notifications away:** `apps/web/e2e/inbox.spec.ts:170` a share stopped; `packages/db/src/notifications.test.ts:158` agrees with `packages/access` about every person and page.
- **Mentioning someone who can't see the page:** `inbox.spec.ts:150` they aren't told, the author is, and can share it.

## Email for mentions and replies

- `apps/web/e2e/inbox.spec.ts:101` what goes unread is emailed once; its link opens the thread; unsubscribing stops the next.
- `apps/server/src/notification-mail.test.ts:155` nothing for what was read first; `:166` nor about a page lost before sending; `:289` one email when two servers look at once; `:222` a failed one is tried again and sent once.
- **Text people wrote stays text:** `packages/notify/src/email.test.ts:47` markup is shown, never used; `:55` and adds no header or link.
- **Unsubscribing:** `apps/server/src/unsubscribe.test.ts:31` one click from a mail app; `:53` opening the link alone changes nothing; `:58` a forged link is refused.

## Slack for mentions and replies

Shown against a stand-in for Slack that answers as its documentation says. **The real Slack is still to be checked by hand** once the app is registered: [sign-in.md](../../deploy/sign-in.md#slack) has the steps.

- `apps/web/e2e/slack.spec.ts:43` an owner connects; a mention left unread reaches its person once; its link opens the page; they turn it off and get email alone; `:102` removed from Slack, it says so and is connected again; disconnected, the choice goes from everyone's inbox.
- **Who connects:** `apps/server/src/slack/routes.test.ts:124` owners and admins only; `:135` Slack's answer is believed only from the person who asked; `:152` and not once they've stopped being an admin.
- **The token:** `apps/server/src/slack/install.test.ts:38` kept encrypted; `:69` opens with no other key and for no other workspace; `packages/db/src/slack.test.ts:54` in no synced table.
- **Words stay words:** `packages/notify/src/slack.test.ts:53` nothing written can ping a channel, hide a link or format the message.
- **When Slack says no:** `apps/server/src/slack/messages.test.ts:160` a dead token is used no more; `:202` told to slow down, that workspace waits and the others go on; `:149` someone who isn't in that Slack is passed over.

## Page history restore

- `apps/web/e2e/history.spec.ts:41` a member restores an old version while another has the page open, and undoes it; `:107` a comment finds its text again.
- **No edit left out, nothing lost by restoring:** `apps/sync/src/history.test.ts:108` what was left alone is kept before later edits replace it; `:174` the page as it was is kept with the change.
- **Only people who can edit:** `history.spec.ts:89` a guest who views or comments has none, in the app or from the server; `apps/server/src/history.test.ts:176` nor anyone else.
- **Expiring:** `apps/sync/src/history.test.ts:337` versions last the days they're told.

## Speed

`pnpm --filter @workspace/web bench:comments` (`apps/web/bench/comments.bench.ts`, not in CI), on an M-series Mac on 2026-12-12, medians of 6 runs against the end-to-end stack:

| | Target | Chromium | WebKit |
| --- | --- | --- | --- |
| A mention reaches its person's inbox | under 5 s | 2.07 s (most 2.09) | 2.10 s (most 2.13) |
| A 200-block page with 200 threads opens with its highlights, more than without | under 50 ms | 36 ms | 40 ms |

- Two seconds of the first are the page service waiting for the page to be quiet. Someone who goes on typing is heard later, after 15 seconds at most.
- The second counts the panel's list of 200 threads too. Those are whole-block threads. 200 on ranges of text, on a 5,000-block page, take 43 ms to place ([decision 0065](../decisions/0065-comments.md)).
- Finding the mentions of a 5,000-block page takes about 3 ms ([decision 0066](../decisions/0066-mentions-and-inbox.md)).
