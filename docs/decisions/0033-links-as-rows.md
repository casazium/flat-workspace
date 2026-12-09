# 0033: Read-only links as uploaded rows

- Status: accepted
- Date: 2026-12-09
- Evidence: `packages/db/migrations/0008_links.sql`, `powersync/sync-config.yaml`, `apps/server/src/upload/changes.ts` (`linkChanges`, `workspaceChange`), `apps/server/src/upload/apply.ts`, `apps/server/src/upload/store.ts` (`flush`, `linksTaken`), `apps/server/src/upload/links.test.ts`, `apps/server/src/powersync.test.ts` (M2 PR 12a)

## Context

PR 12 brings read-only links ([m2-sync.md](../design/m2-sync.md), "Read-only links"). `packages/access` has decided who may make, revoke and keep a link, and what a link gives, since PR 4, and migration 0006 made the `page_link` table and the workspace's `links_enabled` switch. Nothing could make a link, revoke one or flip the switch, and no device could see them. PR 12 is split in four, each leaving the app working: 12a (this record) makes links rows that devices write and the server checks; 12b lets a link open its page through `apps/sync`; 12c is the public page and the share dialog's link section; 12d is the workspace's list of links, its switch and the members screen's "keep" choice.

## Decision

1. **A link is a row the device writes, as shares and memberships are** (decision 0021). A PUT on `page_link` makes one, a PATCH that sets `revoked_at` revokes it, and a PATCH of the workspace row's `links_enabled` switches links for the workspace. They work offline, and the server applies `packages/access`'s rules, refusing with the same codes and "not found" for anything the writer can't see.
2. **The device makes the token and uploads only its SHA-256.** The token is 256 random bits, shown in a URL once, when the link is made, and never again: the product owner chose this over keeping tokens on the device or encrypted on the server (2026-12-09). A person who needs the URL later revokes the link and makes a new one. A link made offline works once it reaches the server. The server sets who made it and when, and refuses a link id or token hash already in use anywhere, without saying where.
3. **A link is revoked, never deleted, and never comes back.** A PATCH can only set `revoked_at`. Clearing it on a revoked link is refused; any other column is refused. The record stays, so the workspace's list can show it in 12d. Links of a deleted page go with it. A revoked link on a page moved into its maker's Private section is deleted with the move (`packages/access`'s `movePage`), so no list names a Private page; a live one still stops the move, as before.
4. **The token's hash lives in a table of its own, `app.page_link_token`, that is never published.** PowerSync copies a table with `SELECT *` when it first sees it, so a publication column list and column grants on `page_link` failed with "permission denied" in PowerSync's snapshot. With the hash elsewhere, `page_link` is published whole, and neither PowerSync's storage nor any device ever holds a hash. The link and its hash are inserted in one statement.
5. **Owners, admins and members receive the workspace's links, revoked ones too; guests receive none.** The `member_workspaces` stream carries each link's page, maker, creation time and revocation time.
6. **Every change to a link tells `apps/sync` to check the link's page again** (`{ p }`), and switching links off tells it to check the whole workspace (`{ w }`). A removal that revokes a person's links names their pages too. 12b gives link connections a check of their own; until then the notices reach only members' and guests' connections, which a link change doesn't affect. Switching on needs no notice. An upload that switches off and on again ends where it started and writes nothing.
7. **Only an upload that makes links reads which link ids and token hashes are taken**, so other uploads keep their fixed query count.

## Consequences

- Making a link needs no network, like the rest of the workspace, and a link that the server refuses ends up in "Couldn't save" (12c shows it).
- A link's URL can't be shown again. The share dialog in 12c says so when the link is made.
- A device that made a link offline holds its token in memory only until the URL is shown; nothing stores it.
- The hash is in a second table; anything reading tokens (12b) joins `page_link_token`.
- Migration 0008 moves hashes stored before it. None can exist outside tests, since nothing made links before 12a.
