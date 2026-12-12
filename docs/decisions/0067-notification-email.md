# 0067: Email about what goes unread

- Status: accepted
- Date: 2026-12-12
- Evidence: `packages/db/migrations/0023_notification_email.sql`; `packages/notify/src/email.ts`; `apps/server/src/notification-mail.ts`, `unsubscribe.ts`, `mail.ts`, `config.ts`, `upload/notifications.ts`; `powersync/sync-config.yaml`; `apps/web/src/rows/notifications.ts`, `workspace/Inbox.tsx`, `menuPlace.ts`; `apps/web/e2e/inbox.spec.ts`
- Plan: [M5](../design/m5-comments.md), PR 3 of 5 (email)
- Sources for the mail headers: [Postmark on List-Unsubscribe](https://postmarkapp.com/support/article/1299-how-to-include-a-list-unsubscribe-header), [Postmark's error codes](https://postmarkapp.com/developer/api/overview), RFC 8058

## Context

The plan's question 4: an email after 10 minutes if a notification is still unread, grouped, with an excerpt of up to 300 characters, on unless the person says no, with one-click unsubscribe. Sign-in codes already go through Postmark (decision 0018).

## Decision

- **One email a person a workspace.** Once the oldest unread notification is 10 minutes old, the email covers everything unread there, newest first, grouped by page, at most 20 listed and the rest counted. So someone in a busy thread gets at most one email every 10 minutes. The server looks every minute.
- **Everything is checked when the email is written**, not when it's queued: still unread, still allowed to see the page (`app.sees_page`), the page not in the trash, email still on, the address verified. There is no queue to go stale. One guest is never named to another, as in the inbox.
- **What was sent is kept per person and workspace**, in `app.notification_email`: emailed up to when, failures and when to try again. It isn't synced. The plan had `emailed_at` on each notification, which would have sent every device a change for every email.
- **`told_at`, not `created_at`, is the clock.** A reply that an edit turns into a mention tells its person again, and the 10 minutes start again. Notifications from before this PR are marked as told long ago, so nobody is emailed a backlog.
- **A lease, as for import jobs.** A server claims a person's email for two minutes in one statement that skips rows another server holds. Sending has a 10-second limit.
- **Failures** wait 1 minute, doubling up to 2 hours. Nothing told more than 24 hours ago is emailed; it stays in the inbox. Three failures in one look end that look, so a Postmark outage isn't met with a request per person. An address Postmark has marked inactive (error 406: it bounced or complained) is dropped, not retried.
- **A stream of its own.** Notification mail goes out on the Postmark stream named by `POSTMARK_NOTIFICATION_STREAM`, so its bounces and complaints can't hold up sign-in codes. **Until that is set, a server that mails through Postmark sends none**, and says so as it starts. The server refuses to start with the stream sign-in codes use.
- **Unsubscribing needs no sign-in.** Each email has the link, and `List-Unsubscribe` and `List-Unsubscribe-Post` headers, with a token signed for that person and workspace by a key derived from `AUTH_SECRET`. Opening the link only shows a button, because mail scanners open links; only a POST turns email off, which is also what a mail app's own unsubscribe button sends. The token doesn't expire, and can do nothing but turn that email off.
- **The setting is a row** (`app.notification_setting`), synced to its person alone, so the checkbox in the inbox works offline and follows an unsubscribe made from an email. No row means on. Turning email on again starts from then: what went unread while it was off isn't sent.
- **Links say where to go.** `/p/<page>?w=<workspace>#thread=<id>` (or `#block=`) opens the right workspace for someone in several, and marks read what was told about that thread or block before they arrived.
- **Names, titles and excerpts are someone else's words.** They're put on one line and escaped, in both parts; no HTML is ever made from a comment's content. Logs name the person's id, never the address or the text.
- **The "@" and "/" lists open above the line** when there's no room below (found in PR 2).

## Consequences

- An email may be sent twice if the server stops between Postmark accepting it and the server noting it. The other choice, noting first, would lose some.
- A notification whose transaction takes over a minute to commit could be passed over by email. It's still in the inbox.
- Someone with the app open who leaves a notification unread is emailed too: the server doesn't know what is on their screen.
- Changing `AUTH_SECRET` breaks the unsubscribe links in emails already sent. The setting in the inbox still works.
- The unsubscribe token is in the link's address, so it appears in the server's request logs.
- The checkbox shows even on a server that sends no notification email.
- Signing in with Google from an email's link comes back to the workspace's start, not to the thread. Signing in by code stays on the link.
