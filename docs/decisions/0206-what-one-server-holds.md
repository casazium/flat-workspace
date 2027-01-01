# 0206: What one server holds

- Status: accepted
- Date: 2027-01-01
- Follows: [0006](0006-row-sync-powersync.md), [0015](0015-staging-host.md), [0192](0192-keep-the-option-of-cells.md)
- Evidence: `tools/load-test` and its tests; the two tables below

## Context

Nobody had measured how many people one server can take. The sizes in [production.md](../../deploy/production.md) were chosen so that everything starts.

## Decision

**A load test of our own, in `tools/load-test`.** Simulated teams of five use a whole copy of the stack as the web app does: they open it, type in the same pages, change cells, open pages, search and reload. It adds teams until something takes too long or fails. [Its README](../../tools/load-test/README.md) says what people do, what counts as too slow, and how to run it. It adds no package from outside.

**On a server people use, it runs with `--careful yes`:** it looks every two seconds, and sends everyone away as soon as things are late or fail. Tried by freezing the database, the page service, PowerSync and the API in turn under 50 people: everyone was gone 4 to 6 seconds later. A healthy run went to its end.

**One server as it ships is good for about 190 people with the app open at the same moment,** on 2 processors. What stops it there isn't the processors, so more of them shouldn't raise it. Plan for the next step at about 150.

## What was measured

On one computer, with every container held to the same processors, 40 seconds a step after a first, small one. Each time is the slowest twentieth's in milliseconds.

**As it ships, on 2 processors:**

| Teams | People | Result | App opens (≤ 5000) | Page opens (≤ 2000) | "Saved" (≤ 1000) | Cell saved (≤ 1000) | Teammate sees the cell (≤ 2000) | Processors | Memory |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 50 | fine | 50 | 18 | 7 | 14 | 94 | 0.2 | 2.0 GB |
| 20 | 100 | fine | 171 | 20 | 9 | 21 | 240 | 0.4 | 2.1 GB |
| 30 | 150 | fine | 154 | 26 | 15 | 32 | 368 | 0.9 | 2.2 GB |
| 38 | 190 | fine | 328 | 58 | 22 | 36 | 594 | 1.3 | 2.3 GB |
| 42 | 210 | **too much**: 8 of 32 apps didn't open | 1029 | 25 | 19 | 28 | 702 | 1.3 | 2.4 GB |

**With six PowerSync processes instead of one, and 300 database connections instead of 100:**

| Processors | People | Result | App opens | Page opens | "Saved" | Cell saved | Teammate sees the cell | Processors used | Memory |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | 200 | fine | 582 | 258 | 62 | 139 | 990 | 1.7 | 3.8 GB |
| 2 | 250 | fine | 735 | 1493 | 278 | 217 | 1473 | 1.9 | 4.6 GB |
| 2 | 300 | fine | 1559 | 1732 | 383 | 170 | 1531 | 2.0 | 4.6 GB |
| 2 | 350 | **too much** | 2600 | 2419 | 670 | 176 | 1720 | 2.0 | 4.5 GB |
| 4 | 400 | fine | 564 | 107 | 42 | 96 | 900 | 3.7 | 4.6 GB |
| 4 | 550 | fine | 939 | 940 | 171 | 93 | 1435 | 4.0 | 4.7 GB |
| 4 | 700 | **too much** | 2669 | 2708 | 726 | 101 | 1715 | 4.0 | 5.0 GB |

What ran out, in order:

1. **PowerSync's own limit of 200 open apps for each process.** It is fixed in its code for the connection our web app uses. The server had a third of its processors left. We didn't run this setup on 4 processors.
2. **Postgres's 100 connections,** once there are more PowerSync processes, each with a pool of its own. In a first, shorter try without raising it, 300 people got errors, and Postgres's log said it had no connections left. That run's figures weren't kept.
3. **The processors, half of them taken by Postgres.** With its history kept in Postgres, PowerSync has every open app look up again what it may see whenever anything synced changes, in any workspace. So the work should grow faster than the number of people. Our steps are too coarse to show it: the limit was between 300 and 350 people on 2 processors, and between 550 and 700 on 4.

Memory wasn't the limit as it ships: 2.4 GB at most, 1 GB of it the virus scanner's. With six PowerSync processes it came to 5.0 GB, and the computer, with 7.75 GB for all its containers, was by then pushing the scanner's memory out, so the real need is nearer 6 GB. That setup wants a server of 8 GB or more. The page service and the API together took less than a third of one processor.

## What the numbers don't say

- They are people busy at the same moment. Everyone here does something every 5 to 25 seconds; real people are mostly away or reading, so a server holds many more accounts than this. The limit of 200 counts open apps, busy or not.
- A rented server's processors are often slower than this computer's (an Apple laptop chip), and share their disk. The 200 doesn't change with that; the other limits do.
- Chat, uploads, imports and the nightly backup were left out, and workspaces were small (230 pages and rows).
- The history PowerSync keeps was short. With a long one each person cost far more, until [decision 0209](0209-how-postgres-plans-syncs-queries.md).
- The simulated people ask PowerSync for its text format, where the app prefers a binary one, and rest after each thing is done, so a slow server gets less to do.
- Above the first limit this was a trial setup. It isn't in the compose files.

## Alternatives considered

- **More PowerSync processes in the compose files now.** Each takes 0.3 to 0.6 GB, and there is no need yet.
- **A bigger server as the first step.** It doesn't move the first limit.
- **PowerSync's websocket connection,** whose limit is a setting. It would change how every device connects, and was not tried.
- **MongoDB for PowerSync's history,** which may avoid the third limit. Its licence, SSPL, isn't one we take.
- **A ready-made load testing tool.** It would send requests, but not hold shared pages open and check that a teammate got the words, which is what people would notice.
