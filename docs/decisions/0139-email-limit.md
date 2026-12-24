# 0139: The server counts its email, and tells the operator before it runs out

- Status: accepted
- Date: 2026-12-24
- Follows: [0018](0018-m2-dependencies-and-providers.md) (Postmark), [0067](0067-notification-email.md) (notification email) and [0093](0093-backups.md) (telling the operator)
- Evidence: `apps/server/src/mail-limit.ts` and its test; `packages/db/src/mail-counts.test.ts`; `apps/web/src/workspace/MailNotice.tsx` and its test

## Context

A sign-in code is the only way in for anyone not using Google. A free email plan stops at its limit, and a paid one charges past it without a way to set a cap. Either way the first sign would have been a person who can't sign in: a refused code is only a line in the server's log, because the screen says the same for every address so that it can't tell who has an account.

## Decision

1. **Every email the server sends is counted,** by day and by what it is for: a sign-in code, a notification, or anything else. The table (migration 0050) holds numbers, times and the provider's status code. It holds no address and nothing a message said.
2. **`MAIL_LIMIT` is this server's share,** a month or a day, so changing plan or provider is a change of setting. The server can't see what else uses the provider's account.
3. **A month starts on `MAIL_LIMIT_RESETS_ON`,** the provider's own day, or on the month's last day where it is shorter. When that isn't set, it is the last 32 dates: early rather than late, since any month of the provider's falls inside them. A day is a UTC date.
4. **The operator is told at 70%, when notifications start to wait, and at the limit,** by email and in the app. Each is told again after a week if it lasts, and at once in a new day or month of the limit. What was told is kept in the database, so a restart doesn't repeat it; it is noted only once the email has gone.
5. **At 80%, notification emails wait** unless `MAIL_HOLD_NOTIFICATIONS=off`. Nobody is claimed while they wait, so nothing counts as a failure. What is still unread goes out once there is room, within the 24 hours a notification may be sent. Email about a workspace's plan is sent once and never tried again, so it doesn't wait. Codes never wait, even past the limit: the provider may still take them.
6. **A refused sign-in code is told of within 5 minutes,** whatever the reason, for a day. Two reasons don't count: an address that is wrong, and one that has bounced. They say nothing about the provider, and anyone joining by invite could cause them.
7. **`MAIL_ALERT_EMAIL` is who is told,** or `BACKUP_ALERT_EMAIL` when it is empty. The app has no account that runs the server, so the account signed in with that address is the one that sees the notice: only its `/api/account` carries the numbers.
8. **Counting never stops an email.** If the count can't be written, that is logged and the email counts as sent.

## Consequences

- The alert by email goes through the provider that may be refusing: the notice in the app is there for that. An operator who never opens the app, with email refused, isn't told; the server's log has it.
- **Without `MAIL_LIMIT_RESETS_ON`, notifications can stay held for weeks after the provider's month starts again.** Held that long, they are never emailed, and stay in the inbox. The guide says so, and what to do.
- The count can be under the provider's: it doesn't know of emails sent before this was deployed, or since the moment a database was restored to, or of one whose count couldn't be written.
- Counting needs a database connection while the sender may hold another, so the admin commands, which had one, now have a second.
- An email that timed out may have gone all the same. It counts as refused, not sent.
- Two servers sending at once can pass 80% by a few emails.
- The table grows by three small rows a day, and isn't pruned.
