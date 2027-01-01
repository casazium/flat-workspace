# 0209: How Postgres plans sync's queries

- Status: accepted
- Date: 2027-01-01
- Follows: [0024](0024-powersync-deployed.md) (how PowerSync's roles are made), [0206](0206-what-one-server-holds.md) (what one server holds)
- Evidence: `packages/db/src/powersync-setup.test.ts`, `apps/server/src/storage-measure.test.ts`; the measurements below, made with `tools/load-test` on a copy of the stack

## Context

The load test was run on a fresh copy, where the history PowerSync keeps of every change was short. With a longer one, 15 people took about four times the processor, and teammates waited four times as long to see a changed cell.

Whenever something synced changes, PowerSync asks Postgres, for everyone who has the app open, what is new in each of their buckets. An index finds that at once. But it names the buckets in a JSON list, and Postgres can't see into one: it guesses 100 buckets, with a ninth of each to read. That looks like so much that it read the whole history, of every workspace, and joined the list to it. So each person's cost grew with everything anyone on the server had ever changed.

## Decision

**PowerSync's storage role plans without hash joins, merge joins or JIT.** `setUpPowerSync` sets this on the role at every deployment (`STORAGE_SETTINGS`). Postgres then goes through the list and looks each bucket up by the index. The roles our services use for the workspace's own data don't change.

**The server's measure of that storage asks for its hash join back.** It signs in as the same role, and joins every entry to its bucket's figures (`measureBuckets`, decision 0025). Without one it compared every entry with every bucket: with 3,000 buckets and 500,000 entries it took 21 s instead of 2. It now turns hash joins on for that one query.

All three are needed. Without hash joins alone, Postgres took a merge join over the whole history when one workspace held most of it. JIT compiles queries that look expensive: in that same case, compiling took the query from 0.1 ms to 3.7.

## What was measured

A history of 515,000 entries, on 6 processors of one computer. Times are the slowest twentieth's.

| People | | That query, on average | Teammate sees the cell | Processors |
| --- | --- | --- | --- | --- |
| 15 | before | 86 ms | 255 ms | 0.4 |
| 15 | after | 0.1 ms | 76 ms | 0.1 |
| 50 | before | 103 ms | 1232 ms | 3.3 |
| 50 | after | 0.04 ms | 82 ms | 0.3 |

- One run after the change, with the computer busy with other work, showed 865 ms and 0.7 processors. The same run again gave the figures above.
- Copying 64,000 changed rows took 3.5 s after and 3.0 s before; compacting then took 5.2 s and 5.6 s. We take both for the same.
- Reading the whole history of a large workspace, as a new device does once, took this query up to two and a half times as long: 155 ms instead of 59 at the most.

## Alternatives considered

- **Telling Postgres that reading by index is cheap** (`random_page_cost`), the usual advice for fast disks. It helped with many small workspaces, and not where one holds most of the history.
- **Turning off reads of whole tables** (`enable_seqscan`). Postgres then read all of it through the index, which took twice as long.
- **Changing the query.** It is PowerSync's own.
- **Compacting more often.** It folds away what was replaced, but every row still has an entry, so the cost would still grow with the server.
- **The settings for the whole database.** Hash joins serve our own queries well.

## Consequences

- They hold from the role's next login, so PowerSync has to start again after the setup. Coolify starts everything again with each deployment. With `deploy/staging`, where a service that hasn't changed keeps running, restart `powersync` once.
- An operator's own values for these three are replaced at the next deployment; anything else set on the role stays.
- Anything of ours that signs in as the storage role plans the same way. A query there that joins whole tables has to ask for its hash join, as the measure does.
- After an update of PowerSync, run the load test on a copy with a long history: a new query may want other settings.
- Decision 0206's limits were measured with a short history. How far more processors go now wasn't measured again.
