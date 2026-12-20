# 0114: Page size and write rate

Status: accepted, 20 December 2026

## Context

The update gate refuses any update over 8 MiB. Nothing limited how large a page could grow or how fast one person could write to it. Each update is checked, applied to two copies of the page and stored as a row, so anyone who can edit a page could grow it, its stored rows, and the work every reader's device does without end, and slow the service for others on the same node.

## Decision

### Page size

A page may grow to 32 MiB encoded (`MAX_PAGE_BYTES`). That is above the largest import (100,000 blocks) and far above anything typed.

- **A running size that errs high.** The gate keeps a running size. It's exact when the gate rebuilds its copy (at load, after a refusal, at the self-check) and when the page is compacted, which encodes the page anyway. Each update taken then adds the most it can grow the encoded page by: its own bytes, plus `SPLIT_BYTES` (64) for each struct it brings and each range it deletes, since either can split an item already on the page into two or three. A split costs about 30 bytes, so the running size stays at or above the page's real size, deletions included.
- **Measuring before refusing.** An update that would take the running size past the limit is measured first: the page is encoded once for its exact size. That happens at most once every 10 seconds, or once a second after something was deleted, so a trimmed page finds its room soon. If there's still no room, the update is refused with its own close code, 4413. A refusal like this counts a tenth as much toward being kept out of the page as a bad edit does, because a page others filled refuses everyone.
- **Deleting past the limit.** An update that adds no content (only deletions, or what the page already has) may go past the limit, so a full page can be trimmed. It may grow the page to a quarter over the limit at most, or to 1 MiB over the page's size when it was loaded, whichever is larger. Deleting every other character splits text and can grow a page, so deletions can't be used to pass that point either.
- **Pages already too large.** A page larger than the limit, from a repair or from before this limit, still opens. Additions are refused, and deletions follow the rule above.
- **Imports.** Bodies written straight to the database by imports are held to the same limit (`storedBody`). A page too large becomes the import's "couldn't be imported" page, and the result lists it.

### Write rate

One person may send one page at most 3,000 updates or 16 MiB a minute (`WRITE_LIMIT`). Fast typing is about 600 updates a minute, and one paste is at most 8 MiB.

- Writes are counted before they're checked, so a flood never reaches the gate. Counts are kept in sixty slots across the minute, so each takes constant time and memory. They're forgotten a while after the person's last connection to the page closes, once nothing in them still counts.
- Past the limit, every one of the person's connections to the page closes with 4429. The person is kept out of it for a minute, as after repeated refusals: a connection still open is refused at its next write, and a new one at its handshake. The count isn't reset, so reconnecting doesn't start a new minute.
- The device keeps what it has and sends it once let back in. The edits weren't wrong, so they aren't refused, which would drop the device's copy.
- Restores and re-imports write as the server and aren't counted. An agent works for its person, so its writes count against that person's budget. Each change it makes keeps the page before and after, so a change is counted at its own size plus twice the page's.

### On the device

- 4413 stops the page as too large, as an update over 8 MiB already did. The page reloads from the server and offers back the text of what was added, saying the page is full and how to make room.
- 4429 stops it as blocked, keeping its edits, so it doesn't reconnect only to be refused.

## Consequences

- A page can't pass 32 MiB by adding to it. Someone who needs more splits it into pages.
- Near the limit the gate may encode the page once a second while someone alternates deleting and adding. One encode of a 32 MiB page is a fraction of a second, so the cost is bounded.
- Agents change large pages less often than small ones: a change to an 8 MiB page uses the person's whole budget for a minute.
- Someone typing in several tabs shares one budget per page, and the limits are several times what anyone types.
