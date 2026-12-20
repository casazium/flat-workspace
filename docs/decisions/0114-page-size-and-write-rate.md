# 0114: Page size and write rate

Status: accepted, 20 December 2026

## Context

The update gate refuses any update over 8 MiB, but nothing limited how large a page could grow or how fast one person could write to it. Each update is checked, applied to two copies of the page, and stored as a row. Anyone who can edit a page could send small valid updates without end, growing the page, the stored rows and the work every reader's device does, and slowing the service for everyone on the same node.

## Decision

- **Page size.** A page may grow to 32 MiB encoded (`MAX_PAGE_BYTES`). That is above the largest import (100,000 blocks) and far above anything typed.
  - The gate keeps a running size. It's exact when the gate rebuilds its copy (at load, after a refusal, at the self-check) and when the page is compacted, which encodes the page anyway, and grows by each update taken. Deletions don't lower it, so it errs high.
  - An update that would take the running size over the limit is measured first: the page is encoded once to get the exact size, at most once every 10 seconds, so a page near the limit doesn't encode itself on every keystroke. If the exact size still leaves no room, the update is refused with its own close code, 4413, and counts as a refusal like any other.
  - An update that adds no content (deletions only, or what the page already has) is always taken, so a full page can be trimmed.
  - A page already larger, from before this limit or from a repair, still opens. Only growth is refused.
  - Bodies written straight to the database by imports are held to the same limit (`storedBody`). A page too large becomes the import's "couldn't be imported" page, and the result lists it.
- **Write rate.** One person may send one page at most 3,000 updates or 16 MiB a minute (`WRITE_LIMIT`). Fast typing is about 600 updates a minute, and one paste is at most 8 MiB.
  - Writes are counted before they're checked, so a flood never reaches the gate.
  - Past the limit, the connection is closed with 4429 and the person is kept out of the page for a minute, as after repeated refusals. The device keeps what it has and sends it once it's let back in. The edits weren't wrong, so they aren't refused: a refusal would drop the device's copy.
  - Restores, re-imports and agents write as the server and aren't counted.
- **On the device.** 4413 stops the page as too large, as an update over 8 MiB already did. The page reloads from the server and offers back the text of what was added, saying the page is full and how to make room. 4429 stops it as blocked, keeping its edits, so it doesn't reconnect only to be refused.

## Consequences

- A page can't pass 32 MiB by editing. Someone who needs more splits it into pages.
- The running size can make the gate measure a full page every 10 seconds while someone keeps adding. One encode of a 32 MiB page is a fraction of a second, so that's bounded.
- Every agent change keeps the page before and after it. On a page near the limit that is up to 64 MiB of history per change. The limit bounds it but doesn't make it small, and agent edits on very large pages may need their own limit later.
- Someone typing in several tabs shares one budget per page. The limits are several times what anyone types.
