# 0037: Remove M1's sign-in, sessions and REST page routes

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/server/src/app.ts`, `apps/server/src/invites.ts` (was `auth.ts`), `apps/server/src/admin/admin.ts`, `apps/server/src/upload/guests.ts`, `deploy/coolify/docker-compose.yml` (M2 PR 13a)

## Context

Since PR 10b the web app reads pages from synced rows and writes them through the upload endpoint, and since PR 5b people sign in with accounts. M1's invite sign-in (`POST /api/invites/accept`, the `fw_session` cookie and `app.session`), `/api/me`, `/api/members`, `/api/sign-out` and the REST page routes (`/api/pages…`) had no client left. The plan's PR 13 removes them, copies M1's members to `legacy_member`, drops M1's tables, and clears other users' page copies from devices. It is split in four, each leaving the app working: 13a (this record) removes the routes; 13b copies the members and adds `admin link-legacy`; 13c drops `app.member` and `app.session`; 13d clears devices.

## Decision

1. **The routes go first, before the copy.** With M1's sign-in closed, nobody can become an M1 member after 13b copies them, so the copy needs no second pass. The tables stay until 13c, and the sync config keeps reading `app.member` for mentions until 13b.
2. **A route scoped to a workspace needs an account and the `x-workspace-id` header.** Signing in comes first: a request without a session is a 401 whatever its header; then a missing header is a 400, a malformed one a 400, and a workspace the account isn't in, or was removed from, the same 404 as one that doesn't exist. Guests get a sync token: `apps/sync` decides each page from their shares. An M1 cookie, even for a session still in the table, signs nobody in.
3. **Every invite has a role.** `createInvite` requires one, and `admin invite` requires `--role`. M1's invites still in the table can't be started (`startRedemption` refuses a role-less invite) and go in 13c.
4. **What M1's code did that still matters stays:** `ensureWorkspace`, `createInvite` and `revokeInvite` move to `invites.ts`; `refreshGuestRows` stays for a guest joining through an invite.
5. **Coolify's health check uses `/api/health`** instead of `/api/me`, and passes only when the database answers.

## Consequences

- `apps/server` no longer serves a page list or a member list; PowerSync's streams are the only source.
- The guest-visible member list (`visibleMembers`) is now enforced only by the sync config's streams, which have their own tests.
- Old M1 sessions in the database are inert until 13c drops the table.
