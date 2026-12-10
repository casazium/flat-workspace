# 0044: Shares name their workspace, and memberships their person's name

- Status: accepted
- Date: 2026-12-10
- Evidence: M2 PR 14d's 10,000-page timings, where a member who joined a workspace of 10,000 pages never saw one; the PowerSync service refused their sync with `PSYNC_S2305: Too many parameter query results (limit of 1000)`. Checked against the service, a workspace of 1,100 members failed the same way. `apps/server/src/powersync.test.ts` reproduces both, with 1,100 pages and 1,100 members; `packages/db/migrations/0013_share_workspace.sql` and `0014_member_names.sql`, with `packages/db/src/share-workspace.test.ts` and `member-names.test.ts`; `apps/server/src/compaction.ts`.

## Context

PowerSync allows a person 1,000 parameter-query results, and over the limit gives them nothing at all, not just the excess (PR 2). The streams were designed so that each workspace costs one result: every query in the member stream filters on the same subquery of the person's memberships.

The member stream's `page_share` query couldn't: a share names a page and a person, not a workspace, so it reached the workspace through a join on `app.page`. PowerSync counts a join's parameter rows one each, so the query cost one result per page in the person's workspaces. Past about 1,000 pages, every owner, admin and member of the workspace synced nothing: no pages, members or links, and the app then told a member who had just joined that they were no longer in the workspace. Guests weren't affected, since their pages come from `guest_page`, keyed on the person alone.

Names had the same flaw. A profile names a person, not a workspace, so the member and guest streams reached a workspace's people through a join of `app.profile` on `app.workspace_member`, one result per member: a workspace of more than about 1,000 members synced nothing either, to members or guests.

The stream tests (PR 9a) used workspaces of a few pages and people, and PR 2 measured the limit with many workspaces, not large ones, so neither met it.

## Decision

1. **A share carries its page's workspace** (`app.page_share.workspace_id`, migration 0013): required, a foreign key to the workspace (a workspace's shares go with it), filled for existing shares from their pages.
2. **Triggers keep it, not writers.** A share takes its page's workspace on every insert and on any change of its page or workspace, whatever the writer supplied; a page's shares follow it should its workspace change. Nothing moves a page between workspaces today, so this is a guard, not a feature.
3. **The member stream filters shares on it** with the same subquery as its other queries, so a workspace costs one result again.
4. **A membership carries its person's name** (`app.workspace_member.name`, migration 0014), copied from the profile by triggers: a membership takes the name when written, whatever the writer supplied, and every write of a profile, even one that leaves the name as it was, copies it to all the person's memberships (a deleted profile clears them). A membership whose person has no profile yet has no name until one arrives.
5. **The streams read names from memberships** (`FROM app.workspace_member AS profile`, skipping those without a name), into the devices' `profile` table as before, so the app reads names unchanged. The member stream sends everyone's; the guest stream sends those who aren't guests. A person's own profile still comes from their own rows. A name can now be in several buckets, one per workspace; the triggers keep the copies equal.
6. **Defragmentation rewrites a profile by touching it**, as before, and the copy trigger rewrites its memberships' names with it, which is why the copy is made on every write and not only on a change (`SYNCED_TABLES.profile.copies`). It rewrites tables with copies first, so the operations the copies leave behind sit before every live row, where compaction folds them.

## Alternatives

- **Keep the join and cap workspaces at about 900 pages.** That is no product.
- **Cap a workspace at about 900 members**, guests included. It would hold today's teams, but the failure past the cap is total and silent, and flat pricing invites large workspaces.
- **Names on the membership row, read by the app from `workspace_member`.** The same storage, but every query that shows a name would change, and the own-profile row would still be separate; reading memberships *as* `profile` leaves the app alone.
- **A separate share stream per page or per user.** Per page is one bucket each, and buckets have the same 1,000 limit; per user would hand a member the shares of every workspace they were ever in, unfiltered.
- **Sync shares through `guest_page` only.** Members need every share for the share dialog and the guest list, which `guest_page` (one row per guest-visible page, including inherited ones) can't stand in for.

## Consequences

- A workspace's size no longer counts toward its members' limit through shares. The stream test covers 1,100 pages.
- A workspace's size no longer counts toward the limit through its people either. The stream test covers 1,100 members, seen by a member and by a guest.
- A rename now writes one row per membership as well as the profile: at most 500 (the workspace cap per person).
- Each workspace's bucket holds one more row per member, its name.
- Any new stream query that reaches a workspace through a join costs a result per joined row. Such a query needs a stream test at more than 1,000 rows.
