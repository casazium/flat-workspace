# M2: sync, auth and permissions

Status: **draft for review (2026-12-06). Not approved.** Milestone M2 of [proposal v3](../research/proposal-v3.md) ("Build plan": rows sync with permission scopes; two clients merge offline edits; guest rules enforced on the server; revocation purges). It builds on [0006](../decisions/0006-row-sync-powersync.md) (PowerSync, self-hosted, Postgres storage), [0007](../decisions/0007-page-bodies.md) (page bodies through Hocuspocus) and the M1 services ([m1-editor.md](m1-editor.md)).

## Goal

People sign in with real accounts that can belong to several workspaces. The sidebar's page tree is synced rows, not an API list: it opens instantly from the device, edits to it work offline, and two devices' offline edits merge. Owners, admins, members and guests each get what the proposal says they get, and the server decides it every time. When someone loses access, their devices lose the data on their next connection, and their open pages close.

M2 builds the row-sync path that M3's databases then use. M3 adds tables to it; it shouldn't need to change how it works.

## What already exists

- **`spikes/row-sync`:** PowerSync 1.29 with Postgres storage, Sync Streams scoped by membership, an HS256 token PowerSync verifies, a write endpoint that checks membership per operation and applies a batch in one transaction, and seven scenarios that pass on 10,000 rows. Measured with the Node client only.
- **`packages/tokens`:** HS256 tokens on `node:crypto`, 60 minutes at most, with the development secret refused in production.
- **`packages/db`:** migrations for page bodies, `app.workspace`, `app.page` (shaped as the proposal's page row: workspace, parent, title, icon, sort key, trash), and M1's temporary `app.member`, `app.invite` and `app.session`.
- **`apps/server`:** invite sign-in per workspace, sync tokens, members, and the page list endpoints (list, create, rename, trash, restore).
- **`apps/sync`:** an access check per document connection (`workspaceAccess`: the page is in the token's workspace and not trashed), and a client that already purges its local copies when the server closes with 4403.
- **[formula-write-contract.md](formula-write-contract.md):** a draft (not approved) for the write endpoint's operations, ledger and per-operation results.

## Scope

**In M2:**

- **Accounts** with Better Auth (MIT, per the proposal): a person has one account and any number of workspace memberships. Invites bring people into a workspace with a role.
- **Roles and sharing:** owner, admin, member, guest; page-level sharing with view or edit; guests see only pages shared with them (and those pages' subpages) and can't create top-level pages.
- **Row sync** of workspaces, members, the page tree and shares through a self-hosted PowerSync service, in development, CI, `deploy/staging` and `deploy/coolify`.
- **One write endpoint** in `apps/server` for every row write from the client's upload queue, authorized per operation.
- **Page bodies under the same rules:** `apps/sync` checks view or edit per connection, read-only connections can't write, and a revocation closes open connections.
- **Revocation that purges** the synced rows, the page-body copies in IndexedDB and the session snapshot on the device.
- **The browser measurement** of `@powersync/web` and **scheduled compaction**, the two open conditions of decision 0006.
- **Removing M1's invite sign-in and page endpoints,** as the M1 plan requires.

**Not in M2:**

| Item | Where it goes |
| --- | --- |
| Database rows, properties, views; formula definitions | M3, on M2's sync path and write endpoint |
| Comments and a "comment" share level | M5 |
| SSO, SCIM, audit logs | After the beta (proposal) |
| Teamspaces, and private pages for members | Not in the MVP table; see question 3 |
| Whole-workspace "available offline" | After the beta (proposal) |
| Turning off offline caching for guests (Business admins) | M7, with plans |

## Design

### Accounts and tokens

- Better Auth owns its tables (`auth.user`, `auth.session`, `auth.account`, `auth.verification`) in their own schema, created by our migrations, not by its CLI at runtime. Its session cookie is the browser's session with `apps/server`.
- `app.workspace_member (workspace_id, user_id, role, created_at, removed_at)` replaces `app.member`. A workspace always has at least one owner; the server refuses a change that would leave none.
- `app.invite` keeps its hashed secret, expiry and use count, gains a `role`, and is redeemed by a signed-in account instead of creating a member.
- `apps/server` issues two short-lived tokens from the session through `packages/tokens`: one for `apps/sync` and one for PowerSync, with different audiences. Both carry only the user id and display name, **not a workspace**: access is looked up on the server per page and per sync stream, so one token covers every workspace and a revocation doesn't wait for a token to expire.
- PowerSync verifies HS256 with a key we configure (as in spike B). Production refuses the development secret, as `apps/server` and `apps/sync` already do.

### Who can see what

Access is defined once, in a new `packages/access` with no UI or framework imports:

| Role | Reads | Writes |
| --- | --- | --- |
| Owner | Every page | Everything, including roles, invites and deleting the workspace |
| Admin | Every page | Everything except owners' roles and deleting the workspace |
| Member | Every page | Every page; can share pages |
| Guest | Pages shared with them, and their subpages | Pages shared with them at edit level and their subpages; subpages under those; never top-level pages; can't share |

Sharing grants `view` or `edit` on a page and everything under it. A share to a member or admin changes nothing in M2, because they already see every page; shares matter for guests and for read-only links.

**The access table.** PowerSync's Sync Streams filter with simple subqueries; they can't walk a page tree. So the server keeps a derived table, `app.page_access (user_id, page_id, workspace_id, level)`, for guests only, written in the same transaction as any change that affects it: a share added or removed, a page moved, created under a shared page, trashed or restored, or a role changed. Members and above are scoped by `workspace_member` alone, so the table stays small.

`packages/access` has two implementations of the same rule: the incremental update the server runs, and a from-scratch computation used only as a test oracle. A property-based test runs random sequences of shares, moves, creates, trashes and role changes, and checks that the table always equals the oracle. This is the proposal's "property-based sync tests" for permissions.

**Sync Streams** (`powersync/sync-config.yaml`, versioned with the server):

- `workspace` and `workspace_member` for every workspace the user belongs to. Guests get member names, not emails.
- `page` rows: for owners, admins and members, every page in the workspace; for guests, the pages in `page_access`.
- `page_share` rows for pages the user can share (members and above).

Trashed pages sync as rows with `trashed_at`, so the trash works offline, and leave a guest's device when the share that covers them goes.

### Writes

Every row write from the client goes through PowerSync's upload queue to one endpoint, `POST /api/sync/upload` in `apps/server`. It is built to sections 2–4 of the formula write contract, generalized to every table: each operation carries an `opId`; a ledger keyed by `(userId, installId, opId)` makes retries safe; each operation applies in its own savepoint; and the response gives one result per operation (`applied`, `duplicate`, `rejected:<code>`, `skipped:dependency`, `expired`). "Not found" and "forbidden" share one code. Permission is checked when each operation applies, so a revoked user's queued writes are refused.

Page writes in M2: create, rename, set icon, move (parent and sort key), trash, restore, and delete from the trash (owners and admins). The server also refuses a move that makes a cycle or takes a page out of what the writer may edit, and a guest's create without an editable parent.

Conflicts are last writer wins per field, in the order writes reach the server (decision 0006, condition 3). Two offline moves that would together make a cycle are resolved on the server: the second is rejected and the client's queue moves on. `FormulaDefinition`'s revision check arrives with M3.

### Page bodies

- `apps/sync`'s access check calls `packages/access`: `edit`, `view` or `none`. A `view` connection is read-only in Hocuspocus, and the update gate also refuses any update from it, so a modified client can't write.
- When access changes, `apps/server` sends a Postgres `NOTIFY` with the affected user and pages in the same transaction. `apps/sync` listens, re-checks every open connection for that user, and closes with 4403 any that lost access, or reconnects as read-only any that went from edit to view. If the listener's connection drops, `apps/sync` re-checks every open connection once it is back.
- Presence shows names from the account, as it does from M1's token now.

### The client

- `@powersync/web` in `apps/web`, with its local SQLite in a database named per user and install (decision 0006, condition 5), so two accounts on one browser never share one.
- The sidebar, page links, mentions and the trash read from the local database. Creating, renaming, moving and trashing pages write locally and queue. The REST page endpoints and `/api/members` go.
- A page row's writes and its body's writes stay separate: creating a page offline queues the row, and its body is created when it is first opened after the row is on the server, as now (0007 condition 1).
- Rejected writes appear in a small "couldn't save" list with the reason, and the local change is undone.
- **Purge.** When a page disappears from the local database because access went, the client deletes its `y-indexeddb` copy and its first-paint data. When a workspace disappears, it deletes everything for that workspace. Sign-out deletes the local database and all page copies for that user. One function does all three, and the end-to-end tests check that IndexedDB holds nothing afterwards.
- Workspace switching for accounts in more than one workspace.

### Operations

- The PowerSync service joins `spikes/row-sync`'s compose file for development and CI (it is already there), and is added to `deploy/staging` and `deploy/coolify` with Postgres at `wal_level=logical` and Postgres bucket storage.
- **Compaction** runs on a schedule (nightly to start), and a metric of operations per live row is logged and exposed on the server's health endpoint. A test churns rows, compacts and checks initial sync returns to normal (decision 0006, condition 1).
- The security page states both revocation limits: rows leave a device only after its pending uploads drain, and a device that never reconnects keeps what it had (condition 4).

## Pull requests

Each leaves the repository buildable and tested, with positive, negative and edge-case suites. Each dependency is added in the pull request that first uses it, with its license checked.

1. **Browser measurement of `@powersync/web`, first.** Extend `spikes/row-sync` with a browser client and Playwright runs on 10,000 rows in Chromium and WebKit, including 4× CPU throttle: initial sync, the reference filter and sort, and a local write. It goes first because a miss against the 200 ms target reopens decision 0006 before anything is built on it. Results in the spike log; decision 0006 updated either way.
2. **Prove the write contract.** Extend `spikes/row-sync` as the contract requires: a lost response, a concurrent retry, a batch with one rejected operation, two offline clients racing, plus a page move that would make a cycle. If the contract changes, it is updated here, and its generic part (sections 2–4) is approved with this plan.
3. **Decision record 0017** for M2's dependencies: Better Auth, `@powersync/web` and its SQLite build (checking the wa-sqlite npm name caveat in the proposal), and the PowerSync service image version. No code.
4. **`packages/access`.** The role table, the incremental access update and the oracle, with the property-based test. Pure code, no database.
5. **Migrations and accounts in `apps/server`.** Better Auth's tables, `workspace_member`, `page_share`, `page_access`; Better Auth wired into Fastify; invites redeemed by accounts; tokens without a workspace claim. M1's `app.member` and `app.session` are migrated or dropped as question 4 decides. The admin CLI's `invite` command keeps working.
6. **Page bodies under the new access rules** in `apps/sync`: view and edit, read-only connections, the gate refusing view-only writes, and closing or downgrading open connections on `NOTIFY`.
7. **The write endpoint** in `apps/server`, with the ledger and per-operation results, for page, share and membership writes. Tests cover every rule in the role table from the negative side: each thing a guest or a removed member must not do is attempted directly against the endpoint.
8. **PowerSync in the stack:** Sync Streams, the service in development, CI, `deploy/staging` and `deploy/coolify`, and scheduled compaction with its metric. Integration tests run the real service, as spike B's did.
9. **The client on synced rows.** `@powersync/web` in `apps/web`; the sidebar, links, mentions and trash from the local database; writes through the queue; the rejected-writes list; workspace switching; purge. The REST page endpoints and `/api/members` are removed in this PR.
10. **Sharing and members interface.** A share dialog (people and view or edit), a members screen for owners and admins (roles, invites, removal), and the guest's view of the sidebar.
11. **Acceptance and demo.** End-to-end tests in Chromium and WebKit against all four services and Postgres, in CI:
    - two browsers rename, move and create pages offline, reconnect, and converge;
    - a guest sees only shared pages and their subpages, can't create a top-level page, and can't read an unshared page by id through the API, `apps/sync` or PowerSync;
    - removing a guest's share closes their open page, removes its rows, and leaves nothing for it in IndexedDB;
    - removing a member from a workspace does the same for the whole workspace;
    - a view-only guest can't type into a page.

    The 10,000-row browser timings from PR 1 are rerun on the real stack. A demo script in `docs/demos/`, and the security page's revocation wording.

PRs 1 and 2 are spikes and can run in parallel; 3 and 4 don't depend on them. The first demo, accounts and sharing on page bodies, comes after PR 6. Synced rows arrive in PR 9.

## Acceptance (from the proposal)

- Rows sync with permission scopes: the page tree, members and shares, each scoped on the server.
- Two clients merge offline edits.
- Guest rules are enforced on the server, for rows, page bodies and writes.
- Revocation purges synced rows, page copies and open connections.
- Decision 0006's conditions are met: browser measurement, scheduled compaction, server-side write authorization, unique local database names, and the revocation caveat documented.
- The usual repository checks and coverage pass.

## Risks

- **Browser performance of `@powersync/web`,** especially WebKit and throttled CPUs. PR 1 measures it before anything depends on it.
- **The access table drifting from the rule.** One module owns both the update and the oracle, and the property-based test compares them.
- **Revocation timing.** Pending uploads delay removal (spike B, finding 3). Tested and documented, not hidden.
- **Better Auth's schema and cookies** around Fastify and our CSRF rules. Its tables come from our migrations, and PR 5 starts with a read-through of what it writes.
- **Four services in CI** add minutes on a billed plan. The PowerSync job runs only when its inputs change, as the formula job does.

## Questions for the product owner

1. **Sign-in methods.** Email with a one-time link needs mail sending, which is otherwise M5. Proposed: email and password plus Google sign-in in M2, with email links when M5 sends mail. Or email links now, with a mail provider chosen in M2?
2. **The write contract.** Approve its generic part (one endpoint, operation ids, ledger, per-operation results) for every row write in M2, with formula definitions still waiting for M3?
3. **Visibility for members.** Proposed: members see every page in the workspace, with no teamspaces or member-private pages in M2 (neither is in the MVP table), so sharing is for guests and read-only links. Is that right?
4. **M1's staging members.** Proposed: drop M1's members and sessions and re-invite partners into accounts, keeping their workspaces and pages. Or migrate each member to a placeholder account they claim?
5. **Read-only link share.** It's in the MVP table. Proposed: in M2 as a share level, served read-only through `apps/sync` with no account, after PR 10. Or move it to M5?
