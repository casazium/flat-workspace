# 0099: Telling owners and admins after a restore

- Status: accepted
- Date: 2026-12-17
- Evidence: `apps/server/src/admin/restore-notice.ts` (`tellOwners`, `restoreNotice`, `restoreRecipients`, `newestChange`), `apps/server/src/admin/admin.ts`, `apps/server/src/admin/bin.ts`, `apps/server/src/config.ts` (`BACKUP_MODE` read by the server), migration `0043_restore_notice.sql`; tests `restore-notice.test.ts`, `config.test.ts` ("backups" suites). [deploy/restore.md](../../deploy/restore.md), "Tell people" and "The drill".
- Plan: [M7 PR 7](../design/m7-7-acceptance.md), from [the M7 plan](../design/m7-beta.md) ("Revocations in the lost window") and the task list's "With the drill (PR 7)". The user chose, on 2026-12-17, to tell owners and admins.

## Context

- **A restore loses every write after the moment chosen, revocations included.** A member removed, a token revoked or a link switched off in that window is back, and only the workspace's owners and admins can see it and undo it.
- **The runbook gave a SQL query** for owners' addresses and left the email to the operator: easy to get wrong under the stress of a restore, and nothing stopped it being sent twice or not at all.
- **A drill runs on a copy of real data.** Anything on its VM that sends email would reach real people about a restore that didn't happen.

## Decision

- **`admin tell-owners --restored-to <time> [--send]`** emails each owner and admin of a workspace that isn't deleted, once, naming all their workspaces. Members and guests aren't told: what's back is for owners and admins to check.
- **A dry run by default:** it prints the moment, the newest change the database holds, who would be told and the message. `--send` sends.
- **The message:** plain text, no links, no workspace content beyond its name, asks for nothing, says the product never asks for a code or a password by email. It goes through the sign-in transport (Postmark's transactional stream), not the notification one.
- **Once each:** a row in `meta.restore_notice` (account, moment) is written after each send, so a run that stops sends only the rest when run again; a crash between the send and the row sends one email twice, never misses one. An account's rows go with it. A different moment is a new round. An advisory lock keeps two runs apart.
- **Failures:** a 422 from Postmark is about that address (inactive or invalid), so it's skipped and named; anything else stops the run. Exit 0 when everyone was told or on a dry run, 1 when someone was skipped or it stopped or refused, 2 on usage.
- **Refused:**
  - while `BACKUP_MODE=restore-only`, which the server now reads as the backup scripts do: a restore not yet checked, or a drill's copy;
  - with mail off;
  - a moment that isn't an ISO time with its zone, is in the future, or is more than 35 days ago (older than any backup is kept: a typo).
- **Not refused: changes after the moment.** A restored server has them by the time anyone tells people: the operator's own checks, the first full backup, devices sending what they did offline. So the newest change is printed, and a warning given only when it's more than an hour *before* the moment, which means the moment is probably wrong. (The plan's review had asked to refuse writes after the moment; that would refuse every real run.)
- **The drill VM runs with mail off and no Stripe, Slack, AI or Google settings**, so its nightly jobs can't reach people or money.
- **What the email can't fix is in the runbook:** accounts deleted in the window come back (deleting one removes it outright), and so do sessions ended in it. The operator deletes those accounts again, named by the deletion emails sent in the window, and signs out each account known to have ended a session, or runs `admin sign-out --all`.

## Consequences

- One migration (0043) and one more admin command; no new dependency.
- Deleted-again accounts are by hand until an admin command for deleting an account exists.
