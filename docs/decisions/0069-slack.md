# 0069: Slack

- Status: accepted
- Date: 2026-12-12
- Evidence: `packages/db/migrations/0025_slack.sql`; `packages/notify/src/slack.ts`, `words.ts`; `apps/server/src/notification-delivery.ts`, `notification-mail.ts`, `slack/`; `apps/web/src/workspace/SlackConnection.tsx`; `apps/web/e2e/slack.spec.ts`; `deploy/slack/manifest.json`
- Plan: [M5](../design/m5-comments.md), PR 5 of 5 (Slack, and acceptance)

## Context

The plan's question 5: direct messages through our own Slack app, which a workspace's owner or admin connects, with people matched by verified email and on by default. Slack's rules below are from its documentation as read on 2026-12-12. **Nothing here has run against Slack itself:** that needs an app registered on the product owner's account. The tests use a stand-in that answers as the documentation says.

## Decision

- **One delivery runner for email and Slack.** The waiting, leases, retries and the check of who may still read, all from [decision 0067](0067-notification-email.md), moved to `notification-delivery.ts`. Each channel has its own progress and its own switch, so one failing or turned off doesn't touch the other.
- **One message a person a workspace, with everything unread,** at most 10 listed and the rest counted. The plan had one message per notification; someone away for an hour would have been pinged for each.
- **Nobody's words become Slack markup.** Messages are Slack's `rich_text` blocks, where text and links are separate values, so a page titled `<!channel>` pings no one and a link can't hide where it goes. The plain-text line Slack shows in a notification is escaped. Links aren't previewed.
- **Three permissions:** `chat:write`, `users:read` and `users:read.email`. The plan also listed `im:write`, which messaging a person by their id doesn't need. The app can't read messages, channels or files.
- **The token is encrypted** with AES-256-GCM under `SLACK_TOKEN_KEY`, which is only in the server's environment, and tied to its workspace, so a row copied to another workspace doesn't open. It is in no API answer, log or synced table. Devices learn the Slack team's name and nothing else.
- **People are looked up by their verified email each time there is something to send.** No Slack id is kept. Someone who isn't in that Slack is passed over.
- **Connecting starts from now.** Nothing told before it is sent, nor anything from while a person had it off.
- **Connecting is tied to who asked.** The link to Slack carries a signed note of the person and the workspace, good for 10 minutes. The answer is believed only from that person's signed-in browser, if they are still an owner or admin. This stops someone being tricked into connecting their Slack to another's workspace.
- **A token Slack says is dead** marks the connection broken, unless it has been connected again meanwhile. The members screen offers to connect again, and the choice leaves people's inboxes. When Slack asks us to slow down, that workspace waits as long as it says, and it isn't counted as a failure.
- **Disconnecting deletes the token and hands it back to Slack,** unless another workspace here is connected to the same Slack team. Slack gives both the same token, and handing it back would cut the other off.
- **No new dependency.** Slack's API is five calls with `fetch`.

## Consequences

- If the server stops between sending a message and recording it, that message is sent again. Slack has no key to prevent this. Email has the same gap.
- Changing `SLACK_TOKEN_KEY` breaks every connection until it is made again.
- A connection outlives the admin who made it: it is the workspace's, and other admins can end it.
- Messages already sent stay in Slack, as email stays in a mailbox.
- Matching is by address alone. Someone whose Slack uses another address gets nothing there, and isn't told why.
- The app removed in Slack is only noticed at the next message.
- Teams other than the one the app is registered in can install it only once public distribution is on in Slack's settings for the app. Listing it in Slack's directory needs their review, and isn't needed for partners.
