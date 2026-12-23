# 0134: A device notes who made a page

- Status: accepted
- Date: 2026-12-23
- Changes: what a new page's row holds on the device ([m2-sync](../design/m2-sync.md), "The Private section"; [0027](0027-writes-through-the-queue.md), point 1)

## Context

A browser test failed twice in CI, days apart: a page made just before the connection dropped couldn't be moved into Private. We first suspected a read of the device's rows that never answered. The second failure's recording showed otherwise. The Move dialog had opened, and said the page couldn't go into Private because someone else had made it.

A device wrote a new page without its maker, for the server to fill in. The dialog knew the page as this person's by its place in the upload queue. Between the upload and the sync that brings the server's row back, it was neither in the queue nor marked as theirs. That is usually well under a second. When the connection drops inside it, it lasts until the device is online again.

## Decision

- **A new page, database or row is written on the device with the person's id in `created_by`.** The server's row replaces it when it arrives.
- **The upload leaves it out,** so a server from before this change takes the page.
- **The server accepts it on a new page when it is the writer's own id, and refuses any other.** The maker still comes from the session. A browser with several tabs has one of them upload for all, and a tab opened before this change would send the column; refusing it would lose the page. It isn't part of what makes a change the same change, so one sent again by a tab of the other version is still known.
- **Move says so when the device's rows haven't answered after four seconds.** Nothing in the recording was stuck, but Move was the one action that would have shown nothing at all if they were. Rows, databases and link lists already say they are loading or opening, and Share opens at once.

## Options considered

- **Treat an empty maker as this person.** Pages whose maker deleted their account are empty too. The dialog would offer a move the server refuses.
- **Keep a list of uploaded pages not yet returned.** A second record to write, clear and keep between restarts, for what one column says.
- **Give the test longer, or wait for the sync before cutting the connection.** The test was right.

## Consequences

- The device's `created_by` is a hint for what to offer. The server still decides every move.
- A page made by the version before this one keeps the old gap until its row comes back.
