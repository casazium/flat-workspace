# 0201: PowerSync has room for everyone our caps allow

- Status: accepted
- Date: 2026-12-31
- Changes: [0052](0052-database-guests.md) (guests on shared databases): what a database costs, and a cap on relations
- Evidence: `apps/server/src/sync-limits.test.ts`; "at every cap at once" in `apps/server/src/powersync-databases.test.ts`; the relation tests in `apps/server/src/upload/databases.test.ts` and `guests.test.ts` there

## Context

PowerSync looks up what a person may see before it sends anything. Past 1,000 such results, it sends that person **nothing at all** (`PSYNC_S2305`), and the app can't tell them why. Our caps were set so that nobody would get there, on the understanding that a workspace costs one result and a shared database one.

Measured against the real service, with 1.29.1 and 1.32.4 alike, they cost more:

| What | Results | Our cap | At the cap |
|---|---|---|---|
| A workspace someone is a member of | 2 | 500 (guest workspaces included) | 1,000 |
| A workspace someone is a guest in | 1 | | |
| A database shared with a guest | 2 | 200 | 400 |
| A relation between two databases a guest reads | 1 | none | no end |

So a member of 500 workspaces, which we allow, got nothing. So did a guest with 200 databases and 599 relations between them; 450 worked.

## Decision

1. **PowerSync's two limits are 2,500** (`powersync/service.yaml`): results, and the buckets they lead to.
2. **A guest sees at most 1,000 relations between databases,** in all their workspaces together. Whatever would take a guest past it is refused: a share, a move, an invitation taken up again, a new relation in a database they read, or the operator restoring a deleted workspace. The person who tried is told why. Deleted relations count, as their links are kept and PowerSync still looks them up. Nothing is refused that adds no relation, so a guest already past the cap can lose some.
3. **Our caps add up to 2,400,** and a test fails if they ever come to more than PowerSync's limits. Another test syncs someone who is at every cap at once.

## Alternatives considered

- **Lower caps under PowerSync's own limit.** About 200 workspaces, 100 databases and 300 relations, which would refuse things that work today.
- **Cheaper streams.** A shared database costs two because a guest's own lost formula edits are looked up apart from the database. A change to the sync rules makes every device download everything again, and wouldn't remove the need for a cap on relations.
- **No cap on relations, and a much higher limit.** A database holds 200 properties, so 200 databases could hold 40,000 relations. Some limit is always met first, and PowerSync's says nothing to anyone.
- **Leaving out the relations past the cap.** Links would be missing from a guest's tables with nothing to say so.

## Consequences

- The worst case syncs: on a development machine the service answered in 0.3 s with all its rows.
- The comments in `powersync/sync-config.yaml` still say 1,000, and one result a database. PowerSync compares that file as text, so correcting a comment would make every device download everything again. Put them right with the next change to the rules.
- Like the other caps on a guest, this one is checked under a workspace's lock. Two workspaces sharing a great deal with the same guest at the same moment could each pass it, and together go past PowerSync's limit too. Nothing short of a lock per guest prevents that, and it takes someone close to every cap.
- Counting costs a query when a change gives a guest a database or adds a relation, and a second when a guest is over.
- A relation shown on both sides is two properties. At exactly one short of the cap the first is saved and the second refused, as already happens at a database's 200 properties.
- The limits are in PowerSync's image, so they take effect when it is rebuilt with the next deployment.
