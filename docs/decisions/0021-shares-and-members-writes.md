# 0021: Shares and memberships as uploaded rows, with kept links in the metadata

- Status: accepted
- Date: 2026-12-07
- Evidence: `apps/server/src/upload/` (`changes.ts`, `store.ts`, `guests.ts`) and `shares.test.ts`, `guests.test.ts` (M2 PR 8b); migration `0006_shares_and_members.sql`

## Context

The M2 plan ([m2-sync.md](../design/m2-sync.md), "Writes") sends every row write through `POST /api/sync/upload`. PR 8a did pages. PR 8b adds the writes that change access itself: sharing a page, changing someone's role and removing them, where an owner or admin may keep some of the person's read-only links (decision 8). `packages/access` already decides all of these (`setShare`, `setRole` with `keepLinks`). What was open is how they look on the wire, how the server writes them, and what M1's REST page routes do about the guest table now that shares can exist.

## Decision

1. **Shares and memberships are rows the client uploads, named as PowerSync needs:** `page_share` by `user_id:page_id` and `workspace_member` by `user_id:workspace_id`, as `guest_page` is. User ids never hold a colon, so the id splits at its first one and page ids may hold colons. A trigger keeps the `id` column, so existing writers (invite redemption) don't change. A column that restates the id must agree with it; any other column but `level` or `role` is refused.
2. **A share's PUT or PATCH sets its level, and its DELETE removes it;** removing a share that isn't there is applied and changes nothing. **A membership's PATCH changes the role and its DELETE removes the person,** keeping their row (`removed_at`) so a re-invite brings back their Private pages. There is no PUT: people join only by invite.
3. **The links a removal keeps ride in the operation's metadata, as `keepLinks`,** since a DELETE carries no columns. They count in the operation's hash, so a retry that keeps different links is a different operation (`payload_mismatch`), not a duplicate.
4. **What a writer can't see is "not found", whatever the operation says:** a share of a page they can't see, and a membership outside who they see in the workspace (`visibleMembers`: a guest never sees another guest). Bad values in such an operation don't change the answer.
5. **The upload writes back memberships, shares and links in bulk, like pages,** and sends `apps/sync` one notice naming everyone whose role, membership or shares changed. A change that leaves things as they were sends nothing.
6. **No jobs table yet.** The plan writes side effects as jobs keyed by `opId`. Every side effect in 8b is a Postgres `NOTIFY`, which is sent only if the transaction commits, and a retried operation is answered from the ledger without running again, so it can't be sent twice. The jobs table arrives with the first side effect outside the transaction, such as mail.
7. **M1's REST page routes keep the guest table current themselves,** rather than writing through the endpoint's core: they still serve M1's sessions, which aren't accounts and so can't be checked by `packages/access`. Each write now runs in a transaction under the workspace's access lock, then recomputes the guest rows of the pages it changed with the same functions the endpoint uses. A write that would break a guest-table cap is answered 409 with the reason, and nothing is written. The routes go in PR 13.
8. **The links table (`app.page_link`) and the workspace's links switch arrive now,** because a removal revokes links. Making, opening and listing links stay in PR 12.

## Consequences

- An upload makes two more queries than in PR 8a, to load links and the links switch: 13 for a one-page upload, still the same for 1 or 200 operations ([decision 0020](0020-upload-in-memory.md)).
- A REST page write now loads its workspace's access rows when the workspace has any shares or guest rows for the pages it changed. Workspaces without guests pay one extra small query per write.
- Two REST writes, or a REST write and an upload, in one workspace now wait for each other. Writes in different workspaces don't.
- The lock on REST writes can't be shown by a sequential test: a test that removes it still passes. PR 8c's concurrent property test is what checks it.
