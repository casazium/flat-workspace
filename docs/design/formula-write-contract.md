# Formula write contract: design

Companion to [formula-semantics.md](formula-semantics.md) and [formula-grammar.md](formula-grammar.md). This is how formula and property writes reach the server over PowerSync's upload queue. It amends [decision 0006](../decisions/0006-row-sync-powersync.md) for these writes.

Status: **draft for M2. Not approved.** It incorporates two rounds of review, one of which ran it against the real PowerSync queue, connector and Postgres. **It must be proven by a spike before it is built:** extend `spikes/row-sync` with a definition table, a lost response, a concurrent retry, a batch with one rejected operation, and two offline clients racing on `rev`. M2's PR 2 proved the parts shared with page writes ([spike log, section 8](../spikes/spike-b-row-sync.md)): `_deleted` deletes carrying metadata, the ledger, lost responses, concurrent retries, a rejected operation in a batch, and the connector. The definition table and the `rev` races remain, for M3.

## 1. One write endpoint

UI, REST and MCP writes all go through one server endpoint. It checks schema-edit permission **before** name resolution or validation, so a refused caller learns no property names. It then runs `validateStored` and enforces limits. Agents get a strict mode: unresolved or ambiguous names return an error with candidates.

## 2. Operations

Each queued operation carries metadata through PowerSync's `trackMetadata`: a random `opId`, `installId`, `createdAt`, an optional `group`, and for definitions `baseRev` and an optional `afterOpId`.

- A plain `DELETE` has no metadata, so deletes are `UPDATE ... SET _deleted = TRUE, _metadata = ?`.
- The connector treats a missing `opId` as a local bug and keeps the transaction queued.
- Group members must be contiguous and in one local transaction.
- A request body is at most **1,000,000 bytes** and 1,000 operations. The client splits larger transactions, keeping groups together, and refuses an oversized single operation or group when it is written.

## 3. Response

The server responds 200 with `{ results: [{ opId, status, rev?, originalStatus? }] }`.

Status is `applied`, `duplicate`, `conflict`, `rejected:<code>`, `skipped:dependency` or `expired`. `duplicate` carries the original status and `rev`. "Not found" and "forbidden" use one rejection code, so a response can't reveal that an id exists.

A 4xx is only for a malformed or unauthenticated request. **No 4xx response completes a transaction:** it stays queued and the client shows a blocked state. The connector completes a transaction only after a 200 whose `results` cover every `opId` exactly once. It surfaces rejected operations and keeps a losing source locally until `property_conflicts` syncs down.

## 4. Processing order

For each operation: **parse, ledger, permission, expiry, group and dependency, existence, revision, apply.**

- **Ledger.** Keyed by `(userId, installId, opId)` with a hash of the payload's canonical JSON, committed in the same transaction as the effect. Claim the key first with `INSERT ... ON CONFLICT DO NOTHING`. If no row is inserted, read and return the committed result. The same key with a different payload is rejected. Only validation failures become `rejected`. Serialization, deadlock and connection errors abort the request as 5xx, so the client retries.
- **Savepoints.** Each operation or group applies in its own savepoint.
- **Permission** is checked when an operation applies, so a revoked user's queued uploads are rejected.
- **Expiry.** The offline limit is 30 days, measured from `min(createdAt, firstSeenAt)`. A `createdAt` more than 5 minutes ahead of server time is rejected. Ledger entries are kept 90 days, longer than the maximum accepted operation age. An expired definition's source is saved as a conflict.
- **Dependencies.** Rejected write keys are persisted per `(userId, installId)` across requests. Row writes are keyed by `(rowId, column)`, and creates and definitions by id. An operation that touches a rejected key, including ids referenced in its payload, is `skipped:dependency`. So is one whose `afterOpId` names a non-applied operation. A bad value in one column doesn't affect another column.
- **Revision.** A definition write is accepted if `rev = baseRev`, or if `afterOpId` is in the ledger for the same user and install and produced the current `rev`. A foreign write breaks that chain.

## 5. Conflicts and ids

- The losing source is saved to `property_conflicts` (`propertyId`, `authorId`, `source`, `languageVersion`, `baseRev`, `createdAt`), synced only to its author while they may read definitions, with a retention period and an admin view. Revocation purges it.
- Creating an existing id, including a tombstoned one, is an error. Ids in an import are always replaced by the server.
- The server always accepts a write that creates a cycle, because two offline clients can each write half of one.

## 6. Remapping

Duplicate, template and import use separate maps for properties, databases, views, rows and options.

- It covers formulas, row values, `FormulaDefinition` keys, `targetDatabaseId`, backlinks, rollup targets, views, filters and join rows.
- A copy gets `rev` 0, a fresh `updatedAt` and its source's `disabled` state, with `updatedBy` null across workspaces.
- Soft-deleted properties and tombstones aren't copied, and references to them stay `missing`.
- A self-relation maps to the new database. When only one of two linked databases is copied, links to the other are kept and backlinks are created through the server.
- `Filter.value` goes through the typed decoder, and unrecognized shapes are dropped with a warning. Person values are re-resolved or dropped across workspaces.
- A test fails when a new schema field isn't declared as id-bearing or id-free.

Exporters escape formula results written to Markdown or YAML.
