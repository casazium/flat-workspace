# 0092: Deleting a workspace and an account

- Status: accepted
- Date: 2026-12-17
- Evidence: `apps/server/src/deletion/deletion.ts`, `deletion/route.ts` and their tests; `packages/db/migrations/0038_deletion.sql` and `packages/db/src/deletion.test.ts`; `apps/server/src/stripe/billing.ts` (`endWorkspace`, deleted workspaces in `sync`), `stripe/api.ts` (`cancelSubscription`'s comment); `apps/server/src/admin/admin.ts` (`delete-workspace`, `restore-workspace`); `apps/server/src/bin.ts` (the nightly purge); `apps/server/src/accounts.ts` (invites to deleted workspaces); `apps/server/src/history.ts` (`deleted` authors); `apps/web/src/workspace/Deletion.tsx`, `HistoryPanel.tsx` (`editedBy`), `CommentsPanel.tsx`
- Plan: [M7](../design/m7-beta.md#deleting-a-workspace-and-an-account), "Deleting a workspace and an account", PR 4. Builds on [decision 0090](0090-ai-on-the-invoice.md) (the final invoice and the ledger that outlives a workspace).

## Context

`deleteWorkspace` was a capability owners had and nothing used, and there was no way to delete an account. Partners must be able to leave with nothing of theirs kept beyond what backups hold, and an owner's mistake must be undoable for a while. Deleting an account row would have cascaded more than intended: a person's read-only links (`page_link.created_by`) and formula conflicts went with them.

## Decision

- **A workspace is deleted by marking it, not by deleting rows:** `workspace.deleted_at` and `deleted_by` (no foreign key, so it outlives that account). In the same transaction, under the workspace's access lock:
  - every membership still in it gets `removed_at` and `removed_reason = 'workspace_deleted'`. Memberships removed before keep their own removal, with no reason.
  - the guest table is rebuilt, so guests' rows go, and with them their copies of comments and relations.
  - its invites are revoked.
  - `{workspace}` and `{users}` access notices go out.

  Everything a removal already stops stops: PowerSync drops the rows and the app purges its copy, apps/sync closes connections, the `api_token_member_gone` trigger revokes tokens and OAuth connections, notifications and favorites go, and Slack and email check membership when they send. Invites also check `deleted_at`, so one made by the operator meanwhile can't be used.
- **Only owners delete, after typing the name.** It's compared after trimming, case and all. A non-member, someone removed and a deleted workspace all get the same 404.
- **Stripe comes after the commit.** `Billing.endWorkspace` syncs the customer, and every sync cancels a deleted workspace's live subscriptions (`prorate: false`, so no refund in the beta; Stripe's comment says "workspace deleted"). Then it runs managed AI's nightly step, so the final invoice is made at once unless a request is still running. A Stripe failure never undoes a deletion: the next event or the nightly check cancels it. This covers a subscription made after the deletion, by a Checkout opened before it: that one bought nothing, so its invoice is refunded in full and the operator is told. Checkout refuses a deleted workspace. The plan's change log records these changes as `deletion` (migration 0038), not as Stripe's.
- **The undo** (`admin restore-workspace`, within 30 days) brings back the memberships with the deletion's reason and rebuilds guest rows. It doesn't bring back:
  - invites (revoked)
  - the subscription (cancelled: the owner buys again; the plan is Free)
  - tokens, notifications and favorites, which the removal took

  It's refused (409) when no membership would come back, because every member's account was deleted since: the workspace would be live, reachable by nobody, and never purged. `--force` restores it anyway, and the operator invites an owner next.

  `admin delete-workspace` lets the operator delete a workspace with no owner to do it, such as one from M1.
- **The purge** runs nightly, after the billing check. It takes workspaces deleted more than 30 days ago and runs `DELETE FROM app.workspace`, and everything else cascades. A workspace is held back, and logged, while its plan says a Stripe subscription is still live, or while it has managed AI with `payer = 'customer'` not yet billed: purging would forget a customer still being charged, or drop usage that was never invoiced (decision 0090 asked for this). Managed AI's ledger stays, without the workspace. Attachment files go at the sweep after, since no row uses them.
- **Every table is accounted for by a test** that reads them from the database. Each is purged by a cascading `workspace_id`, through a named parent, or is on a short list with the reason a workspace's purge leaves it: the workspace itself, the AI ledger, server-wide totals, rate-limit counts, registered OAuth clients, profiles, Stripe events, the upload ledger and search's queues. A table added later without its purge fails it.
- **An account** is deleted by its person within 10 minutes of signing in (`FRESH_SIGN_IN_MINUTES`). It takes the account's lock, then its workspaces' locks in byte order (`COLLATE "C"`), as joins and uploads do, so none of them deadlock. An older session gets a 403 with the code `sign_in_again`, and the app sends a sign-in code and signs in with it before trying again. That is the design's "after a sign-in code", with no new endpoint: a code proves the address, and Better Auth's session records when it began. A fresh Google sign-in also counts.
  - **Refused (409)** while they are the only owner of a workspace with anyone else in it, guests included.
  - **A workspace where they are the only one left, as an owner,** is deleted with it, as above.
  - **A workspace with no owner at all (from M1)** is left to the operator, and only their membership goes.
  - **Their read-only links**, revoked ones too, pass to the workspace's longest-standing other owner, or admin when it has no owner. A link with nobody to pass to goes with the account: its workspace is deleted, or nobody in it could answer for the link.
  - **Then the account row goes.** Cascades take its memberships, Private pages, shares, sessions, tokens, OAuth grants, settings, favorites and notifications. Its waiting sign-in codes are deleted by address.
  - **What it wrote stays, with a null author:** pages' `created_by`, comments, threads, AI usage and agent actions were already `SET NULL`. A formula conflict's author now is too (migration 0038), rather than the conflict being deleted.
- **"A deleted account":** a comment with no author says it. In history, the server marks an author `deleted: true` when the id has no membership in the workspace and no account. A removed member keeps their membership and their name; someone hidden from a guest is still just hidden. The line reads "Ada and a deleted account", "2 deleted accounts", and is capitalized only when our own words start it.
- **What backups keep** is said in both delete screens: "Backups keep deleted data for up to 35 days, then it's gone from them too." There's no privacy page yet. It comes from counsel, and must say the same.

## Consequences

- A deleted workspace still takes its disk and rows for 30 days, and a purge held back by billing is logged nightly until the operator looks.
- An undo after the subscription ended leaves the workspace on Free: the owner buys again. The undo doesn't check the member cap or the 500-workspaces-per-account limit; it's the operator's call.
- Authors in page history from before accounts (if any) that never had an account now read "a deleted account" rather than "Someone".
- Deleting an account deletes its Private pages at once, not after the 30 days a removed member's Private pages are kept: there is no one to give them back to.
- Stripe's test-mode check of a deletion with a live subscription and unbilled AI joins the acceptance list.
