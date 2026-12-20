# 0114: Page size and write rate

Status: accepted, 20 December 2026

## Context

The update gate refuses any update over 8 MiB. Nothing limited how large a page could grow or how fast one person could write to it. Each update is checked, applied to two copies of the page and stored as a row, so anyone who can edit a page could grow it, its stored rows, and the work every reader's device does without end, and slow the service for others on the same node.

## Decision

### Page size

A page may grow to 32 MiB encoded (`MAX_PAGE_BYTES`). That is above the largest import (100,000 blocks) and far above anything typed.

- **A running size that errs high.** The gate keeps a running size. It's exact when the gate rebuilds its copy (at load, after a refusal, at the self-check) and when the page is compacted, which encodes the page anyway. Each update taken then adds the most it can grow the encoded page by (`growthOf`):
  - nothing, if it brings nothing new. A device opening the page sends everything it has, every deletion included, and the page doesn't change;
  - otherwise its bytes less its delete set, plus `SPLIT_BYTES` (64) for each new struct, which can split an item already there, and `RANGE_BYTES` (128) for each deleted range that deletes something not yet deleted, which can split items at both its ends and adds to the page's own delete set.

  A split costs at most about 35 bytes, even with the largest client ids and clocks. Telling new deletions from old looks at a few items a range at most, and a range past that is counted as new. Once the update is applied to the gate's copy, the deletions it really made, a deleted element's children included, are counted again, and charged if there were more. So the running size stays at or above the page's real size.
- **One value an attribute.** An attribute is stored as an item that holds one value. The gate refuses an item holding more, which would be read as its last value with the rest stored unseen, and would count for more on the page than in the update.
- **Measuring before refusing.** An update that would take the running size past the limit is measured first: the page is encoded once for its exact size. That happens at most once every 10 seconds, or once a second after something was deleted, so a trimmed page finds its room soon. If there's still no room, the update is refused with its own close code, 4413. A refusal like this counts a tenth as much toward being kept out of the page as a bad edit does, because a page others filled refuses everyone.
- **Deleting past the limit.** An update that adds no content (only deletions, or what the page already has) may go past the limit, so a full page can be trimmed. It may grow the page to a quarter over the limit at most, or to 1 MiB over the page's size when it was loaded, whichever is larger. Deleting every other character splits text and can grow a page, so deletions can't be used to pass that point either.
- **Pages already too large.** A page larger than the limit, from a repair or from before this limit, still opens. Additions are refused, and deletions follow the rule above.
- **Imports.** Bodies written straight to the database by imports are held to the same limit (`storedBody`). A page too large becomes the import's "couldn't be imported" page, and the result lists it.

### Write rate

One person may send one page at most 3,000 updates or 16 MiB a minute (`WRITE_LIMIT`). Fast typing is about 600 updates a minute, and one paste is at most 8 MiB.

- Writes are counted before they're checked, so a flood never reaches the gate. Counts are kept in sixty slots across the minute, so each takes constant time and memory. They're forgotten only once the person has no connection to the page open and nothing in them is inside the window, or blocks or refusals still count.
- Past the limit, every one of the person's connections to the page closes with 4429. The person is kept out of it for a minute, as after repeated refusals: a connection still open is refused at its next write, and a new one at its handshake. The count isn't reset, so reconnecting doesn't start a new minute.
- The device keeps what it has and sends it once let back in. The edits weren't wrong, so they aren't refused, which would drop the device's copy.
- An agent has a budget of its own for each page: 3,000 updates or 64 MiB a minute. Each change it makes keeps the page before and after, so a change counts its own size plus twice the page's exact size. An agent past its budget, or with too many edits refused, is kept out of the page, and its person's own editor isn't. An agent is also kept out while its person is.
- Restoring a version rewrites the whole page and keeps a version, so one person may restore one page 10 times a minute (`RESTORES_PER_MINUTE`, apps/server). Only restores of a page the person may restore, of a version it has, count. Re-imports run as import jobs, one at a time.

### On the device

- 4413 stops the page as too large, as an update over 8 MiB already did. The page reloads from the server and offers back the text of what was added, saying the page is full and how to make room.
- 4429 stops it as blocked, keeping its edits, so it doesn't reconnect only to be refused.

## Consequences

- A page can't pass 32 MiB by adding to it. Someone who needs more splits it into pages.
- Near the limit the gate may encode the page once a second while someone alternates deleting and adding. One encode of a 32 MiB page is a fraction of a second, so the cost is bounded.
- Agents change large pages less often than small ones. An agent may change a 2 MiB page about 15 times a minute, and a 16 MiB page twice.
- Someone typing in several tabs shares one budget per page, and the limits are several times what anyone types.
