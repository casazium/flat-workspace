# M2: sync, auth and permissions

Status: **draft for review (2026-12-06). Not approved.** Revised the same day from [research on its five open questions](../research/m2-open-questions.md): Google sign-in plus emailed codes instead of passwords, the write contract's generic part, a personal Private section, a guest stream that stays within PowerSync's bucket limit, legacy members kept for mentions, and read-only links. Revised again from an independent review (Opus): an upload connector that can't block revocation, access changes serialized per workspace, PR 5 split so every PR leaves the app working, revocation notices that fit and reach connections still opening, presence refused from and kept from link viewers, purge by reconciliation, guests who don't see other guests, and the deployment and CI wiring PowerSync needs. Milestone M2 of [proposal v3](../research/proposal-v3.md) ("Build plan": rows sync with permission scopes; two clients merge offline edits; guest rules enforced on the server; revocation purges). It builds on [0006](../decisions/0006-row-sync-powersync.md) (PowerSync, self-hosted, Postgres storage), [0007](../decisions/0007-page-bodies.md) (page bodies through Hocuspocus) and the M1 services ([m1-editor.md](m1-editor.md)).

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

- **Accounts** with Better Auth (MIT, per the proposal): a person has one account and any number of workspace memberships. Invites bring people into a workspace with a role. **Sign-in is Google or a one-time code sent by email; there are no passwords.**
- **Sign-in mail:** a small mail transport in `apps/server` that calls a provider's HTTP API, with a development adapter that writes to a file. It sends sign-in codes and nothing else; M5's `packages/notify` can wrap it later.
- **Roles and sharing:** owner, admin, member, guest; page-level sharing with view or edit; guests see only pages shared with them (and those pages' subpages) and can't create top-level pages.
- **A personal Private section** for each member: pages only they can see.
- **Read-only links:** anyone with the link can view a page and its subpages, live, with no account. Its own pull request, and the first thing cut if M2 runs long.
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
| Teamspaces | After M2. Pages get a scope key now, so adding them needs no migration of every row |
| Restricting individual pages from members | Not planned: it needs per-member access rows, which break PowerSync's bucket limit on large workspaces |
| Microsoft sign-in | When a partner on Microsoft 365 asks; identity anchored on the tenant and object ids, never the email |
| Passwords | Not planned for M2 |
| Link expiry and passwords on links | Enterprise extras elsewhere; after the beta |
| Whole-workspace "available offline" | After the beta (proposal) |
| Turning off offline caching for guests (Business admins) | M7, with plans |

## Design

### Accounts and tokens

- Better Auth's tables (`auth.user`, `auth.session`, `auth.account`, `auth.verification`) live in their own schema. Its SQL is generated once and committed as our migration, its runtime schema validation is off, and a test runs its migration planner against our migrations and fails if it would change anything. Its session cookie is the browser's session with `apps/server`.
- **Better Auth is pinned to an exact version** chosen in decision 0018 after reading the patched ranges in its GitHub advisories (1.7.29 was current on 2026-11-28; the November release alone fixed 12). Its advisory feed is watched; expect a patch upgrade about once a month.
- **Hardening:**
  - Its cookie cache is off: one November advisory let revoked sessions stay valid through it.
  - Its rate-limit state is kept in Postgres, not in memory, so it survives restarts and holds across instances. Rate limits are on in every environment, not only production.
  - The client IP for rate limits comes only from a header Caddy and Coolify set from the connection, never from `X-Forwarded-For` as sent by the client.
  - Telemetry is off explicitly, and a weekly CI job checks Better Auth's own advisory list, since the public advisory databases lag it by weeks (decision 0018).
  - Code *sends* are limited per address and per IP, not only code attempts.
  - Asking for a code gives the same response whether or not the address has an account. A code is mailed only to an address that has an account or is redeeming a valid invite, since sign-up is by invite only.
  - Request URLs come from the configured public origin, never `http://` plus the `Host` header as in the official Fastify recipe, so sign-in mail never links to a host an attacker chose.
- **Its organization plugin is not used.** Its invitation rule (the signed-in email must match the invite) conflicts with shareable invite links, and its tables would duplicate ours. Several of its recent advisories were in that plugin.
- **Sign-up happens only by redeeming an invite.** The invite secret is in the URL fragment, which doesn't survive the Google redirect, so redeeming one first records it server-side against a short-lived, httpOnly cookie bound to the OAuth `state`. Accounts are never linked automatically unless both sides have a verified email.
- Sign-in codes: 8 digits, stored hashed, valid for 5 minutes, 3 attempts ([decision 0018](../decisions/0018-m2-dependencies-and-providers.md), from the plugin's source). Since M7 PR 6e: stored encrypted, sent again while live, never past 10 minutes, and counted per address and client ([decision 0095](../decisions/0095-sign-in-codes.md)). Sends are limited per IP by Better Auth and per address by our hook. Codes rather than links, because corporate mail scanners open links and use up single-use tokens.
- `app.workspace_member (workspace_id, user_id, role, created_at, removed_at)` replaces `app.member`, and `app.profile (user_id, name)` holds the display name others see, so synced member lists never carry emails.
- **Owners.** A workspace always has at least one owner once it has members; the server refuses a change that would leave none. Only the admin CLI (`invite --role owner`) and existing owners can make someone an owner. Workspaces carried over from M1 have no owner until the operator's owner invite is redeemed.
- `app.invite` keeps its hashed secret, expiry and use count, gains a `role`, and is redeemed by a signed-in account instead of creating a member.
- **M1's members are not migrated to accounts.** They have no email, so a claim could only be proved by a link anyone could forward. Partners are re-invited. M1's tables stay, unused for sign-in, until the cleanup PR, which copies members to `app.legacy_member (id, workspace_id, name, account_id)` before dropping `app.member` and `app.session`. An operator command, `admin link-legacy <legacy id> <account id or email>`, links one to an account that is or was in the same workspace. Mentions in page bodies store member ids, so the member list maps legacy ids to the linked account's name, or the old name if unlinked. No page body is rewritten.
- **Tokens.** `apps/server` issues two short-lived tokens from the session through `packages/tokens`: one for `apps/sync` and one for PowerSync, with different audiences. Both carry only the user id and display name, **not a workspace**: access is looked up on the server per page and per sync stream, so one token covers every workspace and a revocation doesn't wait for a token to expire. Today `verifyToken` requires a workspace and `apps/sync` trusts it without checking membership, so dropping the claim and adding the membership check land in the same pull request.
- PowerSync verifies HS256 with a key we configure (as in spike B). Production refuses the development secret, as `apps/server` and `apps/sync` already do.

### Who can see what

Access is defined once, in a new `packages/access` with no UI or framework imports:

| Role | Reads | Writes |
| --- | --- | --- |
| Owner | Every page outside others' Private sections | Everything, including roles, invites and deleting the workspace |
| Admin | Every page outside others' Private sections | Everything except owners' roles and deleting the workspace |
| Member | Every page outside others' Private sections | Every such page; can share pages |
| Guest | Pages shared with them, and their subpages | Pages shared with them at edit level and their subpages; subpages under those; never top-level pages; can't share |

Sharing grants `view` or `edit` on a page and everything under it. A share to a member or admin changes nothing in M2, because they already see every workspace page; shares matter for guests and for read-only links.

**Who guests see.** Guests see the workspace's owners, admins and members by name, and themselves, but **not other guests**. A workspace that invites several clients as guests mustn't show one client the others.

**The Private section.** Each member has a Private section in the sidebar. Its pages carry `scope = 'private'` and an `owner_id`, copied from the root page to every page under it. Only the owner sees them; admins and owners don't either, so the Private section is somewhere to draft. A member can move a page out of Private into the workspace at any time. They can move a workspace page into Private only if they created it and every page under it, and nothing in it is shared or linked; owners and admins are bound by the same rule, since Private hides pages from them too (decision 9). Either move rewrites the scope of the subtree, and is refused while a relation would join a database in it to one in the other section ([decision 0117](../decisions/0117-relations-and-moves-between-sections.md)). Pages carry `created_by` for this check; pages from M1 have none and stay in the workspace. A page someone else mostly wrote can still be moved by its creator, since M2 doesn't record who wrote a body; the rule can tighten once M5's history does. Private pages can't be shared with guests or by link until they are moved into the workspace. When a member is removed, their Private pages are kept, unseen, for 30 days so they come back if the member is re-added, then deleted (decision 6 below).

**The scope key.** Every `page` gets a `scope_id`, which in M2 is the workspace id for shared pages and the owner's id for Private ones. Teamspaces later become another kind of scope, keyed the same way, so they need no migration of every row. M3's database rows get the same column.

**The guest table.** PowerSync's Sync Streams filter with nested subqueries and inner joins, but no recursion, outer joins or `UNION`, so they can't walk a page tree. And PowerSync makes one bucket for each distinct value a stream is keyed on, with a limit of 1,000 buckets and 1,000 parameter-query results per user and no documented way to raise either. A stream keyed on page ids would stop a guest with 1,001 pages, counting subpages, from syncing.

So the server keeps one derived table, `app.guest_page (user_id, page_id, workspace_id, level, title, icon, parent_id, sort_key, trashed_at)`: a row for each page a guest can see, with the columns their sidebar needs. The guest stream is keyed on `user_id`, so each guest has one bucket. It is written in the same transaction as any change that affects it: a share added or removed, a page created, moved, renamed, trashed or restored under a share, or a role changed. Members and above are scoped by `workspace_member` alone, so the table holds only guests' rows.

**Fan-out.** A rename or move under a share writes one row per guest who can see the page, and a large move with many guests could write hundreds of thousands of rows in one transaction, all of which PowerSync must replicate and compact. The proposal allows unlimited guests, so "guests are few" can't be assumed. PR 2 measured it ([spike log, section 8](../spikes/spike-b-row-sync.md)): about 11 µs per row in the transaction and 60 µs per row to replicate. PowerSync replicates in commit order, so a large change stalls sync for every user of the service: 400,000 rows (200 guests, a 2,000-page subtree) took 5.4 s to commit and held up an unrelated edit for 19 s. So in M2:

- one change may rewrite at most **20,000 `guest_page` rows**, about 0.2 s to commit and 1 s of everyone's sync; a larger move or share is refused with a message saying why;
- a guest may see at most **10,000 pages**.

Applying a larger change in batches outside the request is left for later, if partners hit the cap.

**Concurrency.** Two transactions that each change access can race: sharing page A while another moves page B under A, or removing a guest while that guest creates a subpage. At READ COMMITTED both could compute from stale state. Every transaction that reads or changes access in a workspace therefore takes `pg_advisory_xact_lock` on that workspace first, and the permission check and the `guest_page` update happen under it. An upload that touches several workspaces takes all their locks up front, in sorted order, so two uploads can't deadlock. Writes in different workspaces don't wait for each other.

`packages/access` has two implementations of the same rule: the incremental update the server runs, and a from-scratch computation used only as a test oracle. A property-based test runs random sequences of shares, moves, creates, trashes, Private moves and role changes, and checks that the table always equals the oracle. A second test runs random pairs of those changes concurrently against Postgres and checks the oracle afterwards. This is the proposal's "property-based sync tests" for permissions.

**Sync Streams** (`powersync/sync-config.yaml`, versioned with the server), with separate queries rather than an `OR`, since each `OR` branch is its own bucket.

PowerSync allows a user 1,000 parameter-query results (2,500 since [decision 0201](../decisions/0201-room-for-every-cap.md), which also measured what each thing costs), and over the limit the user receives nothing at all (`PSYNC_S2305`). Identical subqueries within one stream count once per workspace (PR 2). So every query a user needs per workspace sits in one stream and uses the same subquery, and each workspace costs one result:

- **Owners, admins and members, one stream.** Its queries all filter on `workspace_id IN (SELECT workspace_id FROM workspace_member WHERE user_id = auth.user_id() AND role != 'guest' AND removed_at IS NULL)`:
  - the `workspace`;
  - `workspace_member` and `profile` for everyone in it, the names read from memberships, which carry them (migration 0014), since a join on profiles cost one result per member ([decision 0044](../decisions/0044-share-workspace.md));
  - `legacy_member`, so mentions resolve legacy names;
  - its shared `page` rows;
  - its `page_share` rows, filtered on the workspace each share carries (migration 0013). Reached through a join on `page`, they cost one result per page, and a member of a workspace of more than 1,000 pages got nothing ([decision 0044](../decisions/0044-share-workspace.md)).
- **Guests, one stream with the same pattern for `role = 'guest'`:**
  - the `workspace`;
  - the members a guest may see, leaving out other guests, and their names, from memberships as above.
- **Keyed on the user, one bucket each:**
  - `guest_page`;
  - the user's own `workspace_member` and `profile` rows;
  - `page` rows in their Private section (`owner_id = auth.user_id()`), in workspaces they haven't been removed from (`owner_removed`, kept by a trigger; [decision 0023](../decisions/0023-powersync-streams.md)).

In PR 2, 990 workspaces synced in 749 ms, and 1,001 failed. The server caps a user at **500 workspaces**: redeeming an invite past the cap is refused.

Trashed pages sync as rows with `trashed_at`, so the trash works offline. When a guest loses a share, its pages are ordinary deletes inside their one bucket, which spike B showed reach the device (10,000 rows removed in about 100 ms). A user who loses a workspace loses whole buckets; PR 2 checks that their rows leave the device's SQLite too.

**Replication.** PowerSync's Postgres publication lists the synced tables explicitly, as spike B's does, and never includes the `auth` schema: `auth.account` holds OAuth tokens. The replication role has `SELECT` on the synced tables only.

### Writes

Every row write from the client goes through PowerSync's upload queue to one endpoint, `POST /api/sync/upload` in `apps/server`. PowerSync delivers each write at least once and doesn't remove duplicates: after a lost response it sends the whole transaction again. So the endpoint is built to sections 2–4 of the formula write contract, generalized to every table:

- **Authentication:** the session cookie, with JSON-only requests, which keeps `apps/server`'s existing rule against cross-site form posts.
- **Size:** this route has its own body limit (1,000,000 bytes, per the contract) and at most 1,000 operations; the rest of the API keeps its 64 KB limit.
- Each operation carries a random `opId` in its metadata.
- A ledger keyed by `(userId, installId, opId)`, with a hash of the payload, is committed in the same transaction as the operation's effect, so a retry returns the original result instead of applying twice. It isn't partitioned: a retry on another day must still collide with its first try ([decision 0020](../decisions/0020-upload-in-memory.md)). Entries older than 90 days are deleted daily.
- Each operation applies whole or not at all, and writes are applied before the endpoint returns 200. As built in PR 8a, operations are checked and applied in memory by `packages/access` and written back in a few statements, so no savepoints are needed ([decision 0020](../decisions/0020-upload-in-memory.md)). The ledger records every operation, refused ones too. Savepoints cost nothing measurable (PR 2); round trips do, at about 9 queries per operation. So the endpoint loads the pages, roles and guest levels an upload needs in a few queries, not per operation. The open edition of PowerSync has no custom write checkpoints, so nothing may be applied later in the background.
- **Every authenticated, well-formed request gets a 200** with one result per operation, even when everything is refused (a removed member's whole batch comes back as rejections). 400 is only for a malformed request and 401 only for a missing or expired session.
- **M2 emits `applied`, `duplicate` (with the original result), `rejected:<code>`, `expired`, and `skipped:dependency` only for a later operation on the same row in the same request.** `conflict`, `baseRev`, `afterOpId` and dependencies across requests are reserved in the format and arrive with M3; clients treat a status they don't know as a rejection. "Not found", "forbidden" and an id that already exists in another workspace share one code, so a response never reveals that an id exists.
- **Expiry:** an operation more than 30 days old is `expired`. Ledger entries are kept 90 days, which is only safe while nothing older than 30 days is applied. The age comes from the client's own timestamp, capped by when the server first saw the operation, so expiry protects honest clients from replaying old work, not the server from a hostile one; the ledger and permission checks do that.
- Side effects, such as purge notifications and invite mail, are written as jobs in the same transaction, keyed by `opId`, so a retry can't send them twice. Until something is sent outside the transaction, `NOTIFY` is enough: it goes only on commit, and the ledger keeps a retry from running again ([decision 0021](../decisions/0021-shares-and-members-writes.md)).
- Writes stay naturally safe to repeat where they can (ids made on the client, absolute values, soft deletes), so the ledger is a second line of defence.

Permission is checked when each operation applies, under the workspace's access lock, so a revoked user's queued writes are refused.

**The client connector.** PowerSync's queue is first in, first out, and a device with pending uploads doesn't reach the checkpoint that removes revoked data (spike B, finding 3). So nothing may sit at the head of the queue for ever:

- On a 200 whose results cover every `opId` exactly once, it completes the transaction. Rejected operations go to a local "couldn't save" list with their reason.
- On 5xx and network errors it retries with backoff.
- On 401 it asks `/api/account`. If the session is really gone, the app shows the sign-in screen; local data stays until the person signs in again (the queue then drains) or chooses to discard it, or 30 days pass and someone else signs in (they used to be deleted at once, until [decision 0121](../decisions/0121-changes-wait-for-their-owner.md)).
- On a 400, or any response that doesn't cover every operation, it retries a few times, then copies the transaction to the "couldn't save" list and completes it, so the queue drains and revocation still reaches the device.

This deliberately differs from `spikes/row-sync`, whose connector completes the whole transaction on 400, 403 or 422 with no record, silently throwing away the user's other edits. Tests cover one rejected operation in a transaction of several, and a revoked user whose queue holds a poisoned transaction still being purged.

A rejected change isn't undone by a compensating local write, which would itself be queued. Server state replaces the local change at the next checkpoint after the upload.

Page writes in M2: create, rename, set icon, move (parent and sort key), trash, restore, and delete from the trash (owners and admins). A delete is written as `UPDATE ... SET _deleted = TRUE, _metadata = ?`, which PR 2 confirmed reaches the server as a DELETE carrying its `opId`.

**Guests write through `guest_page`.** A guest's device holds no `page` rows, and PowerSync queues nothing for an update to a row the device doesn't hold. So a guest's client writes to their own `guest_page` row (id `user:page`, with metadata tracked on that table too), and the server turns it into the same write to the page, with the same checks. A guest's new page is created under the id its `guest_page` row will have, so the server's row replaces the local one in place. The server also refuses a move that makes a cycle or takes a page out of what the writer may edit, and a guest's create without an editable parent.

Conflicts are last writer wins per field, in the order writes reach the server (decision 0006, condition 3). Two offline moves that would together make a cycle are resolved on the server: the second is rejected and the client's queue moves on. `FormulaDefinition`'s revision check arrives with M3.

### Page bodies

- `apps/sync`'s access check calls `packages/access`: `edit`, `view` or `none`, from the user's membership and role, not from a token claim. A `view` connection is read-only in Hocuspocus, and the update gate also refuses any update from it, so a modified client can't write.
- **Revocation.** When access changes, `apps/server` sends a Postgres `NOTIFY` in the same transaction. The payload holds only user ids, or a workspace id when a whole workspace's links are switched off, because a payload is limited to 8,000 bytes. On each notification, `apps/sync` bumps a per-user generation counter and re-checks every connection for that user, including ones still between authentication and being connected, which see the new generation and re-check before they finish. This extends the existing per-page guard used by `revoke()`. If the listener's connection drops, `apps/sync` re-checks every connection once it is back.
- **Losing edit rights.** Access going from edit to view closes the connection with a new code, 4430 ("view only"), not 4403, which would make the client delete its copy of a page the person can still read. The client reconnects read-only, makes the editor non-editable, and passes any unsynced local edits to the existing recovery, which keeps the text for the person to copy. At open, the client knows its level from the local database (its role, or `guest_page.level`).
- **Presence.** Names come from the account's profile, as they come from M1's token now. Hocuspocus's read-only mode still accepts presence messages, and today `beforeHandleAwareness` skips connections without a user id; it now **refuses presence from any connection without a user**. View-only members and guests still show their presence, because they are people in the workspace.

### Read-only links

A live, view-only link to a page and its subpages, for people without an account. It reuses PR 6's view check, update gate and revocation, and needs nothing from M5: link viewers see no comments and no history.

- **Token:** a `page_link` row holds who made the link and when it was revoked, and `page_link_token`, which is never synced, holds the SHA-256 of its 256-bit random token (decision 0033). The device makes the token and shows the link's URL once. Turning a link off and on again issues a new token; the old one never comes back.
- **Who can make one:** members and above with edit access. Guests can't, and Private pages can't be linked.
- **A link lasts as long as its creator's membership** (decision 8). Leaving, removal or a change to guest revokes the person's links, for good, so re-adding them doesn't bring the tokens back. An owner or admin removing them can keep chosen links, and becomes each kept link's creator. `packages/access` also refuses a link whose creator can no longer make one, so a revocation the server misses still can't leave a former member reading the page live.
- **Access:** `packages/access` resolves a link to `view` on the shared page and its subpages only. An unknown, revoked, trashed or disabled link gives the same 404.
- **Connecting (PR 12b, decision 0034):** the public page at `/s/:token` posts the token to `POST /api/links/open`, which trades it for a 15-minute sync token naming the link (audience `flat-workspace-link`), so the link itself is never in a websocket URL or a log line. `apps/sync` checks each page the token opens against the link, makes the connection read-only, refuses presence from it, and caps link connections at 100 per page (4429 past that). Lookups are limited to 30 a minute per client address, and the link's last view is written at most once an hour.
- **No presence to link viewers.** Hocuspocus has no per-connection filter on outgoing presence, so members' names and cursors would reach anyone with the link. The connection's send is wrapped (PR 6b) and passes presence only to connections that name a user; a link's connection names none.
- **The public page (PR 12c, decision 0035)** has no PowerSync, no IndexedDB copy, no session cookie and no service worker. Caddy sets its headers for `/s/*`, and Coolify runs the same Caddyfile, since the app serves `/s/` from `index.html`: `X-Robots-Tag: noindex` (and `/s/` is not blocked in robots.txt, or crawlers would never see the noindex), `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, a strict content security policy with no third-party scripts and no WebAssembly, `frame-ancestors 'none'`, and generic Open Graph tags, so a chat app's link preview doesn't show the page's content. Pages linked from the shared page open in place when they are under it.
- **The share dialog's link section (PR 12c):** members make a link on the device, see its URL once with a Copy button, and replace or revoke links. Links on pages above are listed, and a link whose maker left or became a guest says it doesn't open.
- **The switch:** owners and admins can turn off links for the workspace. Turning it off, or revoking a link, closes open link connections through the same `NOTIFY`. Link connections are checked again after any notice, since which notices concern one depends on its link's page.
- A list of the workspace's links, with each one's creator (or "former member"), status and last view, is in its settings.

### The client

- `@powersync/web` in `apps/web`, with its local SQLite in a database named per user and install (decision 0006, condition 5), so two accounts on one browser never share one.
- The sidebar, page links, mentions and the trash read from the local database. Creating, renaming, moving and trashing pages write locally and queue.
- A page row's writes and its body's writes stay separate: creating a page offline queues the row, and its body is created when it is first opened after the row is on the server, as now (0007 condition 1).
- **Purge by reconciliation.** Local page copies are named by user, schema and page, with no workspace, and pages can be removed while the app is closed, so reacting to rows disappearing isn't enough. Instead, once the local database has completed a full sync (never before, or a fresh sign-in would delete everything), the client deletes every page copy and first-paint record whose page isn't in the local database. It runs after each full sync and on 4403. Sign-out deletes the local database and all page copies for that user. The end-to-end tests check that IndexedDB holds nothing for a removed page afterwards.
- **The session snapshot** that lets the workspace open offline is one localStorage key today, holding one workspace. It is keyed per user, and the workspace list comes from the local database.
- **Cutover from M1.** Better Auth gives partners new user ids, so M1's page copies, including unsynced offline edits, belong to a user who no longer exists. Partners are asked to open the app online before the switch so their edits save, and on first sign-in the client deletes copies belonging to other users.
- Workspace switching for accounts in more than one workspace.

### Operations

- The PowerSync service joins `spikes/row-sync`'s compose file for development and CI (it is already there), and is added to `deploy/staging` and `deploy/coolify` with Postgres at `wal_level=logical` and Postgres bucket storage.
- **Routes:** the app's content security policy allows only same-origin connections, so PowerSync is served at `/powersync` on the app's origin, in the Caddyfile (which has only `/api` and `/sync` now), in Coolify and in the Vite development proxy.
- **WebAssembly:** PowerSync's SQLite needs `script-src 'self' 'wasm-unsafe-eval'` (measured in PR 1, [decision 0017](../decisions/0017-powersync-web-client.md)). The policy is sent as a header by Caddy and Coolify, since a `<meta>` policy doesn't reach workers, and the `<meta>` policy in `apps/web/index.html` allows the same.
- **Compaction** runs on a schedule (nightly to start), and a metric of operations per live row is logged and exposed on the server's health endpoint. A test churns rows, compacts and checks initial sync returns to normal (decision 0006, condition 1).
- **Defragmentation.** Compaction folds a bucket's history only from its start, so churn behind a row that never changes stays. After a move into a share and back, 800,000 operations survived compaction until the one unchanged row in each guest's bucket was rewritten (PR 2). A scheduled job finds buckets whose operations far outnumber their rows, rewrites those rows with a no-op update, and compacts. Clients re-download the rewritten rows, so it runs off-peak and a bucket at a time.
- **CI:** the end-to-end job's Postgres comes from GitHub's `services`, without logical replication, so it switches to the compose file. PowerSync already runs in the main test job on every push; CI minutes are watched as the end-to-end job grows.
- The security page states the revocation limits: rows leave a device only after its pending uploads drain (bounded now by the connector's retry limit), a device that never reconnects keeps what it had (condition 4), and a link viewer keeps what is already on screen. It also says that every member sees every page outside Private sections.

## Pull requests

Each leaves the repository buildable and tested, with positive, negative and edge-case suites. Each dependency is added in the pull request that first uses it, with its license checked.

1. **Browser measurement of `@powersync/web`, first.** Extend `spikes/row-sync` with a browser client and Playwright runs on 10,000 rows in Chromium and WebKit, including 4× CPU throttle: initial sync, the reference filter and sort, and a local write, under the app's content security policy. It goes first because a miss against the 200 ms target reopens decision 0006 before anything is built on it. Results in the spike log; decision 0006 updated either way.
2. **Prove the write contract and the guest model.** Extend `spikes/row-sync` as the contract requires: a lost response, a concurrent retry (including the same `opId` from two tabs), a batch with one rejected operation, two offline clients racing, and a page move that would make a cycle. Also check what the plan relies on but PowerSync's docs don't confirm, and measure what it caps:
   - that an update setting `_deleted` and `_metadata` reaches the upload queue as a delete that carries the metadata;
   - that a guest with 1,001 accessible pages syncs through a `guest_page` stream, and the parameter-query count for a user in many workspaces;
   - that a user's rows leave the device's SQLite when they lose a whole bucket;
   - `guest_page` fan-out: a move of a 2,000-page subtree with 200 guests, its transaction time and its replication and compaction cost, to set the caps;
   - the cost of a savepoint per operation at 1,000 operations in one request.

   If the contract changes, it is updated here.
3. **Decision record 0018** for M2's other dependencies and providers (`@powersync/web` and its SQLite build are [decision 0017](../decisions/0017-powersync-web-client.md), from PR 1): Better Auth (exact version, plugins used and not used), the PowerSync service image version, the property-testing library if one is used, and the mail provider (Postmark or Resend, called over HTTP with no SDK; set up with SPF, DKIM and DMARC). No code.
4. **`packages/access`.** The role table, guest visibility of members, Private scope, link shares, the incremental access update and the oracle, with the sequential property test. Pure code, no database. CLAUDE.md's repository layout gains the package.
5. **Accounts,** in two parts, after a read-through of Better Auth's source ([decision 0018's addendum](../decisions/0018-m2-dependencies-and-providers.md#addendum-pr-5s-read-through-2026-12-07)):
   - **5a, the server.** Better Auth's tables, `profile` and `workspace_member`; Better Auth behind an allowlist of four of its routes, with emailed codes, the development mail adapter and the Postmark adapter (moved here from PR 7); the hardening above; invites with roles, redeemed by accounts, and an invite endpoint for owners and admins; the weekly advisory check. The REST page routes and `/api/members` work for an account in the workspace named by the `x-workspace-id` header, after a membership check. Guest invites are refused until PR 8. M1's invite sign-in and tables stay, so the web app is unchanged. The admin CLI's `invite` gains `--role`, including `owner`.
   - **5b, the web app.** The sign-in, code entry and invite screens in `apps/web`, replacing M1's invite page. The app opens the workspace it opened last on the device, or the account's first; switching between workspaces is PR 10c. End-to-end tests read codes from the development mail file and give each browser its own `X-Real-IP`, as the proxy would.
6. **Page bodies under the new rules,** in two parts:
   - **6a.** Tokens without a workspace claim, and in the same PR `apps/sync`'s check of membership and role through `packages/access`: view and edit, read-only connections, the gate refusing view-only writes, and presence refused from connections without a user. Built (2026-12-07): access loads the page, its ancestors and the user's membership row, so shares only need adding in PR 8. A view-only connection may repeat what the page already holds (its handshake), and is closed with the gate's rejection code as soon as it sends anything new; 6b's downgrade must keep a reconnecting client's unsynced edits out of that handshake. The demo seed has no membership, so it now writes bodies itself. `/api/session/token` still takes the workspace header and refuses guests; PR 8 lets guests have tokens.
   - **6b.** Revocation through `NOTIFY` with the per-user generation, the 4430 downgrade and its client handling, and the trial of ways to keep presence from link viewers. Tests include a revocation that lands while a document is loading. Built (2026-12-07):
     - Notices name users (`{"u":[…]}`), pages (`{"p":[…]}`, added for trash and moves) or a workspace (`{"w":…}`), and are split to stay under the payload limit. Trash is the only sender in 6b; membership changes send user notices when they arrive.
     - `apps/sync` keeps three counters (every connection, per user, per page) whose sum a connection records when its access is checked. A different sum at open or at the next message means "check again". A message waits for a check already in flight, so an edit can't land on access that is going. The forced `revoke()` guard stays.
     - 4430 is used in both directions, edit→view and view→edit. The client stops and reports whether edits were unacknowledged; the web editor drops its local copy, offers that text back, and reopens from the server at the new level.
     - Presence: wrapping `Connection.send` worked. Hocuspocus sends every message to a connection through it, including the snapshot at open, so a filter there keeps all presence from connections without a user. The separate-document and non-live fallbacks aren't needed. Hocuspocus stays pinned to an exact version, and unit tests on a bare `Connection` fail if an upgrade sends presence another way.
7. **Google sign-in, and Postmark on staging** (its domain records and server token; the adapter is in 5a), with the invite carried across the redirect. Checked by hand on staging. Built (2026-12-07), with [decision 0018's PR 7 addendum](../decisions/0018-m2-dependencies-and-providers.md#addendum-pr-7-google-sign-in-2026-12-07):
   - Better Auth's Google provider behind two forwarded routes. The app names only where to come back to; the server sets the rest.
   - The invite rides the existing `fw_invite` cookie rather than a new one bound to the state, and `/api/invites/pending` resumes it.
   - Google's tokens are never stored, and failed returns come back with a reason the app shows.
   - `deploy/sign-in.md` covers Postmark's records and the Google client, and has the checks to do by hand on staging.
8. **The write endpoint** in `apps/server`, in two parts:
   - **8a, page writes.** `page_share`, `guest_page` and the `page` scope and `created_by` columns (set from the session; a new page may name only its own writer, [decision 0134](../decisions/0134-a-device-notes-who-made-a-page.md); empty for M1's pages); `POST /api/sync/upload` with the workspace access lock, the ledger, expiry and per-operation results for page writes, guests' writes through `guest_page`, the caps on fan-out and guest pages, and the upload's query count. `apps/sync` reads sections and shares, and M1's REST routes skip Private pages. Built (2026-12-07), with [decision 0020](../decisions/0020-upload-in-memory.md):
     - Each operation is checked and applied in memory by `packages/access`, the same rules `apps/sync` uses, and the upload is written back in a fixed number of statements: one operation or 200 make the same number of queries. No savepoints; the ledger isn't partitioned.
     - Every rule a guest, a removed member or a stranger must not break is attempted directly against the endpoint. Shares are seeded straight into the tables in these tests, since writing them is 8b.
     - The guest-row cap counts across an upload. A body over 1 MB is a 413.
     - Guest invites still wait for 8b, and M1's REST routes don't update `guest_page`, which is harmless while nothing writes shares.
   - **8b, shares and members.** Share, role and removal writes through the same endpoint, including `keepLinks` on removals and the links a removal revokes (the link table arrives here), and M1's REST page routes keeping `guest_page` current. Built (2026-12-07), with [decision 0021](../decisions/0021-shares-and-members-writes.md):
     - Shares and memberships are rows named `user_id:page_id` and `user_id:workspace_id`. A share's PUT or PATCH sets its level and its DELETE removes it; a membership's PATCH changes the role and its DELETE removes the person. Nobody joins through an upload. Kept links ride in the removal's metadata and count in its hash.
     - A share of a page the writer can't see, or a membership they don't see (a guest never sees another guest), is "not found" whatever it says.
     - People whose role, membership or shares changed get a notice to `apps/sync`.
     - No jobs table yet: every side effect so far is a `NOTIFY` in the transaction, which the ledger already keeps from repeating.
     - M1's REST page writes run under the access lock and recompute the guest rows of the pages they change; one that would break a cap is a 409.
   - **8c, guests in.** Guest invites and guests' sync tokens; the workspace cap on joining; deleting a removed member's Private pages after 30 days (decision 6); and the concurrent property test against Postgres, which is also what checks the access lock on M1's REST writes. It starts from `spikes/row-sync/src/m2`. Built (2026-12-07), with [decision 0022](../decisions/0022-guests-in.md):
     - Owners and admins invite guests. A guest gets their profile, a sync token, the members list without other guests, and the upload endpoint. M1's page routes still refuse guests until 10a reads pages from synced rows.
     - Redeeming an invite takes the workspace's access lock after the account's, and a returning guest's kept shares rebuild their guest rows in the same transaction. The 500-workspace cap was already enforced in 5a.
     - The server deletes removed members' Private pages daily, one workspace at a time under its access lock.
     - The concurrent test runs random pairs from every writer, released together from behind a held lock, and checks the oracle and the tree after each. Removing the lock from any writer fails a test.
9. **PowerSync in the stack,** in three parts:
   - **9a, streams.** Sync Streams, the explicit publication and replication role, the PowerSync token, and the product's PowerSync service in the compose file for development and CI. Integration tests run the real service, as spike B's did. Built (2026-12-07), with [decision 0023](../decisions/0023-powersync-streams.md):
     - The streams are in `powersync/`. `profile` and `page_share` reach a workspace's bucket through a join, because PowerSync 1.29 lets a query return one table's columns and lets joins only filter.
     - A removed member's Private pages leave their devices through a flag on the page, `owner_removed`, kept by triggers, so `own_rows` stays one bucket per user.
     - PowerSync's publication is always named `powersync`, and it copies tables only when it first starts or when its streams change. So it starts after migrating, and a migration that publishes a table ships with a change to the streams.
     - `POST /api/powersync/token` names only the account, with its own audience.
   - **9b, routes and deployments.** The `/powersync` route in Caddy, Coolify and Vite, with the content security policy for its WebAssembly; the service and the replication role's login in `deploy/staging` and `deploy/coolify`; and the end-to-end CI job on the compose file. Built (2026-12-07), with [decision 0024](../decisions/0024-powersync-deployed.md):
     - A one-shot `powersync-setup` service runs `node packages/db/src/bin.ts powersync` before PowerSync starts. It migrates, gives the role its login, and makes PowerSync's storage role and database, on every start.
     - PowerSync's configuration is baked into an image, and its entrypoint encodes `TOKEN_SECRET` as PowerSync's key (`POWERSYNC_TOKEN_SECRET` since M7 PR 6f, [decision 0096](../decisions/0096-token-keys-and-grant-types.md)).
     - Caddy sends the content security policy as a header, so it reaches workers. The policy allows `'wasm-unsafe-eval'` and still blocks eval.
   - **9c, compaction.** Scheduled compaction and defragmentation, with their metric on the health endpoint, and the churn test. Built (2026-12-08), with [decision 0025](../decisions/0025-compaction.md):
     - Compaction alone leaves ordinary editing in place: a workspace's bucket starts with the workspace's row, which rarely changes, and compaction folds history only up to a bucket's oldest live row. So defragmentation does most of the work. apps/server rewrites the live rows of buckets with over 1,000 stuck operations at 02:30 UTC, and PowerSync's own `compact` command runs at 03:00 UTC in a `powersync-compact` service.
     - The metric is measured from PowerSync's storage tables at start and at 04:00 UTC. It is logged and served, as totals only, at a new `GET /api/health`.
10. **The client on synced rows,** in three parts:
    - **10a.** `@powersync/web` in `apps/web`, read-only: the sidebar, links, mentions and trash from the local database; purge by reconciliation; the snapshot keyed per user. Built (2026-12-08), with [decision 0026](../decisions/0026-client-on-synced-rows.md):
      - Writes still go through M1's routes and come back through PowerSync; guests read their shared pages with no controls to change them.
      - Chromium's shared worker keeps a signed-out user's rows file open, so each load sweeps away every rows database but the one it opens. The rows themselves are emptied at sign-out.
      - The end-to-end stack runs its own PowerSync on its own database.
    - **10b.** Writes through the queue, the connector and its 401 handling, and the "couldn't save" list. Built (2026-12-08), with [decision 0027](../decisions/0027-writes-through-the-queue.md):
      - Creating, renaming, trashing and restoring pages are written on the device and work offline; a new page's text opens once its creation reaches the server. Moving pages, icons and deleting from the trash arrive with the interfaces that use them, and guests' writes through `guest_page` with their view of the sidebar (PR 11).
      - Sign-out asks when changes are waiting; a session that ends without signing out keeps the person's rows, and their queue, until the next sign-in.
      - Sort keys moved to `@workspace/schema`; the write and upload tests run on PowerSync's real queue with `@powersync/node`.
    - **10c.** The Private section and workspace switching. Built (2026-12-08), with [decision 0028](../decisions/0028-private-section-and-switching.md):
      - Members, admins and owners have a Private section in the sidebar; new pages there, and subpages of Private pages, are Private. Guests have none. The trash marks Private pages.
      - An account in more than one workspace switches from the sidebar, offline too, and the device opens the one chosen next time. Removed from one, the person is offered the others.
11. **Sharing and members interface,** in four parts, each leaving the app working:
    - **11a.** A members screen for owners and admins: roles, invite links and removal, written through the upload queue (invites through `POST /api/invites`). The app follows the person's own role as the device's rows change. The "keep" choice for a removed person's links moves to PR 12, since no link can exist before it. Built (2026-12-08), with [decision 0029](../decisions/0029-members-screen.md):
      - Role changes and removals work offline and are refused by the server's own rules, with the person named in "Couldn't save"; invite links let one person in and need the network.
    - **11b.** A share dialog: people and view or edit. Built (2026-12-08), with [decision 0030](../decisions/0030-share-dialog.md):
      - Members and above share workspace pages with guests at view or edit, offline too; the dialog shows shares from pages above read-only, and refusals name the page and the person in "Couldn't save".
    - **11c.** Moving pages, including in and out of Private, with the reason when a move is refused, and one step that removes a page's shares (and, from PR 12, links), then moves it. Built (2026-12-08), with [decision 0031](../decisions/0031-moving-pages.md):
      - Members and above move pages anywhere in the workspace or their Private section, offline too; Private is closed in the dialog, with the reason, for a subtree with pages others made; moving into Private stops its shares in the same transaction; a refused move shows the server's reason.
    - **11d.** The guest's view of the sidebar, and guests' writes through `guest_page`. Built (2026-12-08), with [decision 0032](../decisions/0032-guest-view-and-writes.md):
      - Guests see the pages shared with them under "Shared with you"; on pages shared to edit they rename, add pages inside, move within what they can edit, trash and restore, offline too, written to their own rows; view-only pages stay read-only; refusals name the page in "Couldn't save".
12. **Read-only links**, with a short threat model in the pull request: the token, `/s/:token`, the public page and its headers in Caddy and Coolify, presence kept from link viewers (or the non-live fallback from 6b), the workspace switch and the list of links with their creators, and on the members screen a removed person's live links with a "keep" choice for each (from 11a); open link connections close when a removal revokes their link. Negative tests for revoked, trashed and disabled links, a link to a sibling page or another workspace, presence sent from a link connection, and a write attempted over one. **The first thing cut if M2 runs long;** it then moves to early M3, since nothing in M5 is needed for it. In four parts, each leaving the app working:
    - **12a.** Links as rows: made, revoked and switched off through the upload queue, synced to owners, admins and members, and notices for `apps/sync`. Built (2026-12-09), with [decision 0033](../decisions/0033-links-as-rows.md):
      - The device makes a link's 256-bit token and uploads only its SHA-256; the URL is shown once. Links are revoked, never deleted, and never come back. The hash lives in `page_link_token`, which isn't published, because PowerSync copies a table with `SELECT *`. A revoked link on a page moved into Private is deleted with the move.
    - **12b.** A link opens its page through `apps/sync`: `/s/:token`'s exchange for a short-lived sync token scoped to the link, read-only link connections with presence refused from and kept from them, a cap per page, rate-limited lookups, last view recorded, open link connections closed by the notices, and the threat model.
    - **12c.** The public page at `/s/:token` with its headers in Caddy and Coolify, and the share dialog's link section: make, copy once, revoke.
    - **12d.** The workspace's list of links with their makers (or "former member"), status and last view; the switch; and the members screen's "keep" choice for a removed person's live links. Built (2026-12-09), with [decision 0036](../decisions/0036-link-list.md):
      - Owners and admins get a Links screen at `/links`: every link, live then revoked, with why a live one doesn't open, and Revoke. The switch is written on the device as a PATCH of `workspace.links_enabled`.
      - Removing someone, or making them a guest, lists their live links to keep; kept ids go up in the operation's metadata as `keepLinks`.
13. **Cleanup.** Copy M1's members to `legacy_member` and add `admin link-legacy` (after a search for any other stored member ids); drop `app.member`, `app.session`, M1's invite sign-in, the REST page routes and `/api/members`; delete other users' page copies on first sign-in. The cutover steps for staging go in its README. The search found mentions in page bodies to be the only stored M1 member ids: every other column naming a person references `auth."user"`. In four parts, each leaving the app working:
    - **13a.** Remove M1's invite sign-in and sessions, `/api/me`, `/api/members`, `/api/sign-out` and the REST page routes; every invite has a role. First, so no M1 member is made after the copy. Built (2026-12-09), with [decision 0037](../decisions/0037-remove-m1-sign-in.md).
    - **13b.** Copy `app.member` to `app.legacy_member` with an optional `account_id`, point the sync config and compaction at it, show a linked account's name in mentions, and add `admin link-legacy`. Built (2026-12-09), with [decision 0039](../decisions/0039-legacy-members.md): a link names an account by id or email that is or was in the workspace, `admin legacy` lists them, and a new mention can't pick an M1 member.
    - **13c.** Drop `app.member` and `app.session` (taken out of PowerSync's publication first) and M1's role-less invites; the staging README's cutover steps. Built (2026-12-09), with [decision 0040](../decisions/0040-drop-m1-tables.md): any member 0011 missed is copied first, and every invite now has a role.
    - **13d.** On first sign-in, delete other users' page copies from the device, sparing a previous user's unsent edits. Built (2026-12-09), with [decision 0041](../decisions/0041-sweep-page-copies.md): the editor marks a copy holding unsaved edits, and every confirmed sign-in deletes other people's copies except those marked in the last 30 days.
14. **Acceptance and demo.** End-to-end tests in Chromium and WebKit against all four services and Postgres, in CI:
    - two browsers rename, move and create pages offline, reconnect, and converge;
    - a guest sees only shared pages and their subpages, and no other guests; can't create a top-level page; and can't read an unshared page by id through the API, `apps/sync` or PowerSync;
    - removing a guest's share closes their open page, removes its rows, and leaves nothing for it in IndexedDB, including when the app was closed at the time;
    - removing a member from a workspace does the same for the whole workspace, even with a poisoned transaction in their upload queue;
    - a view-only guest can't type into a page, and a guest dropped from edit to view keeps the page open read-only, with their unsaved text recoverable;
    - another member, an admin and a guest can't see a member's Private pages;
    - a read-only link shows the page without signing in, shows no members' presence, and stops working when revoked;
    - signing in with an emailed code, through the development mail adapter. Google sign-in is checked by hand on staging, and in the demo script.

    The 10,000-row browser timings from PR 1 are rerun on the real stack. A demo script in `docs/demos/`, and the security page's revocation wording.

    Many of these were already tested end to end by earlier PRs (`apps/web/e2e`); PR 14 fills the gaps, in four parts:
    - **14a.** Read-only links: open without signing in, read-only and live; no presence reaches a viewer, while a member's connection gets it; revoking a link, or turning links off, closes an open viewer and stops the link opening, and turning them back on opens it again. An owner, an admin and a guest don't get a member's Private page. Built (2026-12-09).
    - **14b.** A guest can't read an unshared page by id through the API, `apps/sync` or PowerSync; sees no other guests; can't create a top-level page; and removing their share leaves nothing for the page in IndexedDB, including when the app was closed. Built (2026-12-09): `e2e/guest-isolation.spec.ts` probes each route with the guest's own tokens, and the same probes on a shared page show they can see one.
    - **14c.** Two browsers rename, move and create pages offline and converge; removing a member works with a poisoned transaction in their upload queue; a guest dropped from edit to view keeps the page read-only, with unsaved text recoverable. Built (2026-12-09): `e2e/offline.spec.ts`. It found two bugs in reconnecting after an offline drop from edit to view, fixed in the editor with [decision 0043](../decisions/0043-stale-refusals.md): the page stopped at "refused again", and the text offered back could be replaced with an empty file. The poisoned-queue test runs in Chromium only, as Playwright's WebKit lets the app's uploads through a route.
    - **14d.** The 10,000-row timings on the real stack, the demo script, the security page's wording, and a list mapping each acceptance item to the tests that show it. In progress: [the security page](../security.md), [the demo script](../demos/m2-sync.md) and [the acceptance list](m2-acceptance.md) are written. The list found one gap, now closed: guests on the same shared page saw each other's presence; `apps/sync` now keeps other guests' presence from a guest ([decision 0045](../decisions/0045-guest-presence.md)). The timings ([spike log, section 9](../spikes/spike-b-row-sync.md)) found two failures, both fixed: workspaces over 1,000 pages or members synced nothing ([decision 0044](../decisions/0044-share-workspace.md)), and the device's page-tree queries scanned the whole table at each step, so the sidebar took minutes to change at 10,000 pages. With both fixed, a new device lists 10,000 pages in 0.8–1.5 s and a rename shows in 0.23–0.49 s.

PRs 1 and 2 are spikes and can run in parallel; 3 and 4 don't depend on them. The first demo, accounts and permissions on page bodies, comes after PR 6b. Synced rows arrive in PR 10a. Every PR leaves the running app working: the M1 routes serve the sidebar until 10a replaces them, and are removed only in 13.

## Acceptance (from the proposal)

- Rows sync with permission scopes: the page tree, members and shares, each scoped on the server.
- Two clients merge offline edits.
- Guest rules are enforced on the server, for rows, page bodies, presence and writes.
- Revocation purges synced rows, page copies and open connections, including read-only link viewers, and isn't blocked by a stuck upload.
- Decision 0006's conditions are met: browser measurement, scheduled compaction, server-side write authorization, unique local database names, and the revocation caveat documented.
- The usual repository checks and coverage pass.

## Risks

- **Browser performance of `@powersync/web`,** especially WebKit and throttled CPUs. PR 1 measures it before anything depends on it.
- **The access table drifting from the rule,** sequentially or under concurrency. One module owns both the update and the oracle; property tests compare them, one of them concurrent, and access changes are serialized per workspace.
- **Guest fan-out.** Large moves in workspaces with many guests write many rows and stall everyone's sync while they replicate. PR 2 measured it, and the plan caps it at 20,000 rows per change.
- **Revocation timing.** Pending uploads delay removal (spike B, finding 3). The connector bounds how long, and the limit is documented, not hidden.
- **Better Auth's security record.** It has shipped many advisories in 2026, including 12 in one release. It is pinned exactly, its feed is watched, its cookie cache is off, and we avoid the plugin most of them were in.
- **PowerSync's limits** aren't fully documented. PR 2 found the parameter-query limit loses a user's whole sync, not just the excess. The streams cost one result per workspace, and memberships are capped at 500. A query that reaches the workspace through a join costs one result per joined row: shares and names did, until PR 14d found it ([decision 0044](../decisions/0044-share-workspace.md)). A new query that joins needs a stream test past 1,000 rows. PR 2 also confirmed that losing a workspace removes its rows from the device.
- **Presence leaking to link viewers.** Hocuspocus can't filter outgoing presence per connection. PR 6b wraps the connection's send instead (built; see 6b), which depends on Hocuspocus's internals at the pinned version.
- **Mail deliverability.** Sign-in now depends on mail arriving. A reputable transactional provider with SPF, DKIM and DMARC, and Google as a second way in.
- **Read-only links on our own domain** could be abused to host phishing. They are unlisted, view-only and can be turned off per workspace; a separate domain for public pages is revisited if abuse appears.
- **Fourteen pull requests, some split in parts.** M2 is the proposal's longest milestone (weeks 3–8). Read-only links are cut first if it runs long.
- **CI minutes on a billed plan.** Four services in the end-to-end job, which is watched as it grows.

## Decisions to confirm

The first five were open questions in the first draft. The plan follows the recommendation in [the research](../research/m2-open-questions.md); the next two came from the independent review. Approving the plan confirmed those seven. The last two were decided in PR 4 from [further research](../research/m2-links-and-private-moves.md).

1. **Sign-in:** Google and emailed one-time codes, no passwords, with a mail provider chosen in M2. Passwords would need mail for verification and reset anyway. (Fallback if no mail in M2: invite-only passwords of at least 15 characters with a breached-password check, for staging only.)
2. **The write contract:** its generic part (one endpoint, operation ids, ledger, per-operation results, expiry) for every row write in M2, with revision checks and conflicts reserved for M3.
3. **Visibility:** members see every workspace page, plus a personal Private section that owners and admins can't see; no teamspaces in M2, but pages get a scope key so they can follow.
4. **M1's staging members:** re-invited rather than migrated, with `legacy_member` keeping names in existing mentions.
5. **Read-only links:** in M2, as PR 12, and the first thing cut if M2 runs long (then early M3).
6. **A removed member's Private pages** are kept, unseen by anyone, for 30 days, then deleted.
7. **Guests don't see other guests** in the member list, mentions or presence.
8. **Links end with their creator's membership,** unless an owner or admin keeps them when removing the person. Most comparable products keep a departed creator's links working; ours are live, so a removed person holding a link would keep reading every new edit.
9. **Only a page's creator can move it into Private,** and only when every page under it is theirs too and nothing in it is shared or linked. No role bypasses this. Letting an owner recover a removed member's Private pages within the 30 days, and a "duplicate into Private", are left for later decisions.
