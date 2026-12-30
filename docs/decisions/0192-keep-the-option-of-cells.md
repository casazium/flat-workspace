# 0192: Keep the option of cells, and don't build them

- Status: accepted
- Date: 2026-12-30
- Follows: [0044](0044-share-workspace.md) (shares name their workspace)
- Evidence: `packages/db/src/workspace-tables.test.ts`

## Context

One Postgres takes every write, and one PowerSync reads every change from it. Should that ever be too little, the way on is several **cells**: complete copies of the system (database, sync, page service, files), each holding some of the workspaces. Teams share nothing with each other, so the split is a natural one.

Nothing says that it's needed. Where the first limit lies isn't known, as no load test has been run on a server like production's, and cheaper steps come first: a bigger machine, Postgres on its own, several copies of the API. But a few habits, cheap to keep now, would be costly to put right later.

An audit on 2026-12-30 read the tables from a database made by all the migrations. Of 84 tables, 51 have a `workspace_id`, 19 aren't a workspace's, and 14 are a workspace's and lack it.

## Decision

**Cells aren't built.** New work keeps them possible:

1. **A new table that holds workspace data has its own `workspace_id`,** `NOT NULL` and never changed. Any other is listed in the test, with a reason.
2. **No query, job, constraint or foreign key needs rows of two workspaces.** A feature that must, such as one person's inbox, gets a decision record, and its code lives in the one place that record names. Server-wide totals can be added up from several databases.
3. **Accounts stay apart.** A workspace table may refer to a user's id (`auth."user"(id)`) and to nothing else of sign-in's, and says what happens when the account is deleted. Workspace queries don't join `auth`: they carry what they need, as memberships carry names.

**A test keeps the first rule, and the part of the third that is about foreign keys.** It fails when a table has no `workspace_id`, or one that can be empty, and is on no list; when a list has no reason for a table, or names one that is gone, listed twice or put right; and when a table refers to anything of sign-in's but a user's id.

It holds three lists: tables that aren't a workspace's (19); two special cases; and the 13 known gaps, which may only shrink. The special cases are `app.write_ledger`, as one upload may change several workspaces, and `app.ai_billed`, whose `workspace_id` can be empty because a billing record outlives its workspace.

## What breaks the rules today, and stays

- **Rule 1:** the known gaps. The four `page_bodies` tables matter most, as they hold what people write and grow with each edit.
- **Rule 2:** the sync stream of a person's own rows, and their one local database; uploads that change several workspaces; deleting an account; and limits on a person counted over all their workspaces.
- **Rule 3:** about ten reads of the sign-in tables, mostly for an address or to see that an account exists, and the page service's check that a session is live.

None is worth changing for its own sake. Whoever works on one of these places for another reason leaves it closer to the rules.

## Alternatives

- **Building cells now.** Weeks of work, and every release and backup done several times over, for a limit nobody has met.
- **No rules until they're needed.** Each new table without a `workspace_id` would then have to be filled in on live data.
- **Making the known gaps right now.** The page tables would need a migration on every page's text, for nothing anyone would notice.
- **Forbidding features that span workspaces.** People belong to several workspaces and want one inbox. Such features are allowed, in a place that can be found.

## Consequences

- The test can't tell whether a reason is a good one, whether code changes a `workspace_id`, whether a query needs two workspaces, or whether it joins `auth`. Review has to.
- Page addresses (`/p/<page id>`) and page connections don't name a workspace. With cells each would need a lookup. That isn't decided here, though it costs more the longer it waits.
- One large workspace is no faster in a cell of its own. That was a matter of what a save reads ([0187](0187-saves-read-only-what-they-need.md), [0190](0190-changes-read-what-is-under-a-page.md)).

**Look at this again when** Postgres stays short of processor or memory, or PowerSync falls behind the changes, and a bigger machine is no longer a sensible answer; when a customer must have their data in another region or on its own; when an outage or a bad release reached more customers than is acceptable; or when a timed restore comes near the two-hour target.
