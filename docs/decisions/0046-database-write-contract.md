# 0046: The write contract for databases, as the spike proved it

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 1's spike, `spikes/row-sync/src/m3` (endpoint, device, tests against Postgres and the PowerSync service), with its results in [spike B's log, section 10](../spikes/spike-b-row-sync.md).

## Context

The [formula write contract](../design/formula-write-contract.md) was drafted for M2 and left unapproved until a spike proved the parts M2 didn't use: a definition table, revision races between offline devices, and `afterOpId` chains. The [M3 plan](../design/m3-databases.md) added per-property merging of a row's values, because a PowerSync `PATCH` carries a JSON column whole, and it asked PR 1 to time the first sync of 10,000 rows of ten properties.

## Decision

The contract is approved for M3, as drafted, with these amendments:

1. **Cell edits list their properties.** A `row_values` write carries `props`, the property ids it changed, in its metadata. The server applies only those keys (`cells - cleared || set`), each last writer winning, and refuses a cell edit without `props`. A listed property missing from the object, or null in it, clears the cell.
2. **The column is `cells`, not `values`.** `values` is a keyword in Postgres and SQLite alike.
3. **A new definition may carry `rev: 0`.** A PowerSync `PUT` sends every column the device wrote, and the device sets `rev` to 0 so its first edit has a base. Any other value is refused: only the server assigns revisions.
4. **A definition edit needs `baseRev` or `afterOpId`.** Without either it is refused as invalid.
5. **A chain is per install.** `afterOpId` continues a chain only when it names an applied write by the same person from the same install; naming another install's write, or one the server never saw, is `skipped:dependency`.
6. **Skipped definition edits are kept, like conflicts.** An edit skipped because its chain broke is the author's latest source, so it goes to `property_conflicts` too, keyed by the write (`installId:opId`), so a retried request doesn't add it twice.
7. **Dependencies across requests come from the ledger only.** The ledger already records every write's status, so a chain's dependency is read from it; a separate table of rejected keys isn't needed. Within a request, a failed write's keys (its id, or a row's id and property for a cell edit) skip later writes that touch them, so a bad value in one cell doesn't skip edits to another.
8. **A device needs no new upload queue logic.** M2's connector completes a transaction on a 200 that covers every opId; a conflict lands in "couldn't save" like a rejection, and the server's source replaces the device's at the next checkpoint while `property_conflicts` brings the losing source to its author.

## Alternatives

- **One row per cell**, so PowerSync's own row-level last-writer-wins would merge cells. 10,000 rows of ten properties would be 100,000 synced rows; the plan's storage keeps one row per database row, and `props` makes the merge per cell.
- **Server-side three-way merge of `cells`** against the device's last-synced copy. The device would have to send its base, which PowerSync doesn't keep; `props` says the same thing in a few bytes.
- **Rejecting a definition `PUT` that carries `rev`.** The device would then need a column it doesn't upload, or a local-only table for revisions; accepting exactly 0 is simpler.
