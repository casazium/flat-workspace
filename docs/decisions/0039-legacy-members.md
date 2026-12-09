# 0039: M1's members kept as legacy members, linkable to accounts

- Status: accepted
- Date: 2026-12-09
- Evidence: `packages/db/migrations/0011_legacy_members.sql`, `powersync/sync-config.yaml`, `apps/web/src/rows/queries.ts` (`PEOPLE_SQL`), `packages/editor/src/tiptap/refs.ts`, `apps/server/src/admin/legacy.ts`

## Context

M1's members had no account and weren't migrated to one: partners were invited again (docs/design/m2-sync.md, "Accounts and tokens"). Mentions in page bodies store the member's id, and a search in 13 found them to be the only stored M1 member ids. Until now devices read M1's members straight from `app.member`, which 13c drops. M1's sign-in is gone since 13a, so `app.member` gains no rows.

## Decision

1. **Migration 0011 copies `app.member` once into `app.legacy_member`**, with each id, workspace, name and creation time, and an `account_id` that starts empty. No trigger keeps them in step: nothing writes `app.member` any more. The table is published to PowerSync, readable by its role, and the streams and nightly compaction read it instead of `app.member`, which stays published, unread, until 13c drops it.
2. **An operator links an M1 member to an account** with `admin link-legacy <legacy id> <account id or email>`. The email is matched without regard to case or surrounding spaces. The account must be, or have been, in the M1 member's workspace: a link shows that account's name to everyone there, so it can't name a stranger. Linking again replaces the link; a refused link leaves the old one. `admin legacy <workspace id>` lists a workspace's M1 members and their links. Deleting the account unlinks it.
3. **Devices show the linked account's name** in mentions of the M1 member when they hold that account's profile, and the old name otherwise, including when the profile's name is blank. A rename of the account reaches the old mentions too. No page body is rewritten.
4. **A new mention can't pick an M1 member.** They have no account to notify or share with, so the people list carries them as not pickable: the mention store resolves their names, but the picker offers accounts only. An M1 member whose id is also an account in the workspace is that account, listed once.

## Consequences

- Guests see M1's members, as they did before, so mentions of them in shared pages resolve.
- 13c can drop `app.member` and `app.session` once they leave PowerSync's publication.
- Mentions of an unlinked M1 member keep their M1 name for good; that is the intended fallback.
