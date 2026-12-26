# 0162: Search reads each team's changes in turn

- Status: accepted
- Date: 2026-12-26
- Evidence: `packages/db/migrations/0056_search_turns.sql`, `apps/server/src/search/indexer.ts`, `indexer.test.ts` beside it, `packages/db/src/search.test.ts`
- Changes: [0073](0073-search.md), "Decision: the index"

## Context

One worker keeps search's index for every team on a server. It read changed pages in one line, the longest waiting first. An import makes thousands of pages due at once, so a page typed after it, in any team, waited for the whole import. A browser test that imports 6,000 pages was probably making a search test after it fail this way: it failed in two full runs without this change, and passed in one with it.

Catch-ups had the same fault. Changing a property's type makes every row of its database due, and with the pauses between them 50,000 rows take about 20 minutes, during which another team's rows weren't read.

## Decision

**Teams take turns, a page each.** The worker lists the teams with a page due, reads the longest waiting page of each, and lists them again. Changes still go before catch-ups, and each kind has its own turns.

**Each due page names its team** (`app.page_text_due.workspace_id`, written as changes are folded). The table's index is by change or catch-up, then team, then when each is due, so listing the teams skips from one to the next and costs by the number of teams waiting, not by their pages.

**A page whose team isn't known is still read.** Its team is empty when the page was deleted before its change was folded, or when a server from before the migration made it due. Those pages take turns as one team.

## Consequences

- **Measured** on an Apple-silicon laptop, Postgres 17.6 in Docker, with 30,000 pages of one team waiting: a page made in another team was searchable after 2.0 to 2.1 seconds, which is the 2 seconds it waits for more typing. Before, it wasn't after 40.
- While the migration runs, a search waits for it: 0.46 seconds with 100,000 pages due. Saving a page doesn't.
- Reading stays in one line, so the import itself is read no faster. It ran at 535 pages a second, against 611 before, in one run of 5 seconds each.
- **A team still waits for its own import.** Someone who imports 6,000 pages and then types finds the typed page once the import is read. That could be mended the same way, by turns within a team, if it's ever noticed.
- A team that joins waits for the rest of the round and then goes last in the next: at most two pages of each other team. With hundreds of teams changing pages at once, the wait grows with their number.
