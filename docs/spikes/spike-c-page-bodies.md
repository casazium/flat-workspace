# Spike C: page bodies — design and working log

Goal (docs/tasks.md): Hocuspocus with our own update log and snapshot compaction in Postgres; multiplex 50 documents over one socket; reject invalid client updates before they are applied and broadcast.

Proposal rules this must satisfy (proposal-v3, "Sync and storage rules"): page bodies are stored as an update log, compacted into snapshots after N updates or 5 minutes idle; history keeps periodic snapshots with an expiry; garbage collection stays on; the server checks access on every document connection.

Code: `spikes/page-bodies`, using the Postgres container from `spikes/row-sync/docker-compose.yml` (already started in CI).

Status: **complete.** Decided in [decision record 0007](../decisions/0007-page-bodies.md). The design below is as built; section 3 records the two design reviews, and section 4 the implementation reviews, which changed it. Results are in section 5.

## 1. Design

### 1.1 Hocuspocus 4.9 behavior this relies on (verified in its source)

- `beforeSync({ type, payload, connection })` runs before every sync message is applied: type 0 SyncStep1 (state vector only), 1 SyncStep2 and 2 Update (`payload` is the Yjs update). It runs **before** Hocuspocus's own read-only check.
- If a `beforeSync` hook throws, the message is not applied, the connection's queue is cleared, and only **that document's connection** closes, with the thrown `{ code, reason }` sent to the client. Other documents on the same websocket are unaffected.
- Hocuspocus acknowledges SyncStep2 and Update as "synced" right after applying them, before any persistence hook runs, and `readSyncStep2`/`readUpdate` swallow apply errors and still acknowledge.
- `onChange` is fired from an un-awaited promise chain; a rejected hook becomes an unhandled rejection.
- Throwing from `beforeUnloadDocument` cancels the unload.
- After a per-document close, the provider keeps sending that document's updates; the server queues them as unauthenticated and terminates the **whole socket** after 1,000 messages or 5 MB.
- Messages relayed by the Redis extension skip `beforeSync`. This design is single-instance per page (section 1.6).

### 1.2 Update gate: validate before the live document changes

One `UpdateGate` per loaded document, held in a `WeakMap` keyed by the Hocuspocus `Document` instance (old and new instances of one page can coexist briefly). If `beforeSync` finds no gate for a document, it rejects: the gate fails closed.

The gate holds:

- **A shadow `Y.Doc`** equal to the live document.
- **An index** of every element with an id (`element → id`) and a count per id.

`check(update, connection)` for SyncStep2 and Update messages:

0. **Read-only connections** skip the gate entirely: Hocuspocus refuses their changes itself, and applying them to the shadow would make it diverge (a viewer's delete would free an id in the index that the live page still uses).
1. Reject updates over 8 MB (the websocket `maxPayload` is set to the same).
2. Apply the update to the shadow in one transaction; keep `transaction.changed` and `transaction.deleteSet`. Reject if Yjs throws.
3. **Missing history:** an update that depends on changes the server doesn't have (it lost an unwritten update in a crash, or the client flushed queued offline updates first) is detected from the update's bytes (`missesHistory`), **before it touches either document**, and refused with a resync code. Nothing is parked on the server: Hocuspocus applies whatever a hook lets through, and Yjs would then send parked content to syncing clients and write it into snapshots, unvalidated. The client still holds the missing changes. It buffers outgoing updates, redoes the handshake on the same socket with backoff, and its SyncStep2 delivers everything the server lacks, checked as one update.
4. **Structure the editor never produces** is rejected: any root type other than `body`; map entries (`parentSub`) on `body`; formatting items anywhere except inside `XmlText`; subdocuments (`ContentDoc`); attribute keys the schema doesn't declare for that node or mark; attribute values that aren't JSON primitives. (ProseMirror silently drops unknown attributes, and y-prosemirror's serializer skips several of these, so without this check they would be stored and broadcast unvalidated.)
5. **Validation unit.** For each changed type:
   - an `XmlText`: its parent element, checked against its schema node (text well-formed, marks allowed, mark attributes valid), **including the parent's content match**. An empty `XmlText` serializes to nothing, so one could sit in a `tableRow` or a `divider` unnoticed and fill with text later. The parent check catches it when it fills, and step 4 rejects an `XmlText` where the parent allows no text at all.
   - an element whose attributes changed: that element's attributes;
   - an element whose children changed: its child sequence is run through the schema's content expression by name, which costs no conversion. Each `XmlText` is expanded into its delta's text nodes, and an empty `body` is valid, as `yDocToDoc` treats it. Every child created in this transaction is validated in full.
   - **a table, or any row in it, whose children changed:** the table's equal-width rule is re-checked across all rows. This counts children only.
   A keystroke therefore costs one paragraph, not the enclosing top-level block. A 5,000-item list or a big table no longer costs a full validation. Depth is checked as the ancestor count plus the subtree depth, at most `MAX_DEPTH`.
   The per-node rules move out of `parseDoc` into an exported `checkNodeLocal` in `packages/editor`, so the gate and `parseDoc` share one implementation.
6. **Ids.** Elements created in the transaction add their ids. Elements in the delete set remove theirs. Id attribute changes swap the old id for the new one. An id counted twice is rejected. Index changes are staged and committed only when the update is accepted.
   - **Timing:** created and deleted elements are collected in the shadow's `afterTransaction` handler, before Yjs garbage-collects deleted content. Created elements come from the `beforeState`→`afterState` clock ranges, deleted ones from iterating the delete set. After `applyUpdate` returns, the delete set can no longer be mapped back to elements.
7. **Accept:** apply the update to the live document **synchronously inside the hook**, with Hocuspocus's own origin (`{ source: "connection", connection }`). Yjs emits no update event for a transaction that changes nothing, so Hocuspocus's later apply is a clean no-op: one broadcast, one writer row, and the acknowledgement still sent.
   - **The gate is the configuration-level `beforeSync`.** Hocuspocus runs configuration hooks after every extension, so nothing can throw after the update is live.
   - Because revocation or expiry can land during earlier hooks, the gate re-checks `readOnly`, `document.hasConnection(connection)` and token expiry itself.
8. **Reject:** rebuild the shadow from the live document. Every accepted update is already live, so the rebuild loses nothing. Then throw `{ code: 4422, reason }`. The index needs no rebuild because changes were staged.
9. **Self-check:** in `afterHandleMessage`, compare the shadow and live document with `Y.equalSnapshots` (state vector and delete set). On a mismatch, log and rebuild. This runs on every message in tests and on a sample in production.

Server-side writes are built on a copy of the document and encoded as an update, which then goes through `check` like any client's. (The repair in 1.4 runs before the gate exists; the gate is then built on the repaired page, which validates all of it.) A direct connection mutates the live document in place, which leaves no point at which to check it, so it isn't used.

**Rejection rate limit.** A rebuild is a full encode and decode, about 20–40 ms on 5,000 blocks, and it blocks the event loop. After 3 rejections in 1 minute for one user and page, that user's connections to that page are refused for 5 minutes.

**Clients must stop on a rejection.** The client wrapper destroys the provider when its document is closed with 4422, and reconnects on the resync code. Otherwise its updates would pile up and terminate the shared socket, taking the other pages with it.

**Reference implementation.** `fullCheck(doc)` applies the same structural rules to the whole document and then runs `yDocToDoc`. Tests and the property test compare the gate's verdict with it; the benchmark uses it as the baseline (about 28 ms on 5,000 blocks).

### 1.3 Access

- `onAuthenticate` verifies an HS256 JWT (as in Spike B) and calls `access(userId, pageId)`, which returns `"edit"`, `"view"` or `"none"`. `"none"` refuses the connection; `"view"` sets it read-only.
- Access is re-checked while connected:
  - Each connection has a timer at its token's `exp` that closes it, so viewers who never send anything are covered too. The gate also checks expiry.
  - `revoke(userId, pageId)` closes that user's connections to the page right away. In the product, the membership change that causes the revocation calls it.
- Awareness (presence) is out of scope. Its `user` field must come from the authenticated context; that is an M1 follow-up.

### 1.4 Storage in Postgres

Schema `page_bodies`, created idempotently by `migrate()`:

```sql
page_body    (page_id text PRIMARY KEY, snapshot bytea NOT NULL, compacted_at timestamptz NOT NULL, holder_epoch bigint NOT NULL DEFAULT 0)
page_update  (seq bigserial PRIMARY KEY, page_id text NOT NULL, update bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())
             INDEX (page_id, seq)
page_history (page_id text, taken_at timestamptz, snapshot bytea NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY (page_id, taken_at))
```

**A page_body row means the body exists.** `createBody(pageId)` inserts the empty-page snapshot when a page is created. Loading a page with no `page_body` row is an error (404), never an empty page, so a lost body can't be mistaken for a new one.

**One writer per page, fenced.** `page_body` gets a `holder_epoch bigint`. Loading a page first bumps it (`UPDATE … SET holder_epoch = holder_epoch + 1 RETURNING holder_epoch`), and the loaded page remembers its epoch.
- Every append runs `SELECT holder_epoch … FOR SHARE` and inserts only if the epoch still matches. Compaction checks it under its `FOR UPDATE`.
- The bump needs a row lock that conflicts with both, so it waits for in-flight appends. The new holder's load then sees every row the old holder managed to write.
- The old holder's later writes fail as **fenced**. It then unloads its copy, and its clients re-sync to the new holder, carrying any edits that were never written.
- This replaces session advisory locks. The review showed a lock is lost silently when its connection drops (a Postgres restart or a pooler), after which two processes could write. With fencing, the newest loader wins and a stale one can't write or compact.

**Append.** The live document's `update` event hands every update to a per-page writer. The writer never throws: failures are logged and retried with backoff, and updates stay in memory until written. One insert per page is in flight at a time; updates that arrive meanwhile are merged with `Y.mergeUpdates` into the next row.

**Persisted acknowledgement.** Hocuspocus's "synced" acknowledgement only means the update was applied, not saved. State vectors can't express this, because a delete-only change doesn't move them.
- The gate numbers accepted updates per page and tells the sending connection its number (a stateless message).
- After each write, the server broadcasts "persisted through n".
- The client wrapper reports "saved" only when it has no unacknowledged changes and every number it was given is at most n.

**Unload.** `beforeUnloadDocument` throws, cancelling the unload, while the writer holds unwritten updates. Hocuspocus never retries a cancelled unload, so the writer calls `unloadDocument` itself once it drains and the page has no connections. Compaction runs in `beforeUnloadDocument`, once the writer is empty. Writer state is dropped only in `afterUnloadDocument`, because Hocuspocus can still abort an unload after the hooks.

**Load.** In one `REPEATABLE READ` transaction, read the snapshot and **all** of the page's `page_update` rows in `seq` order, then decode them with `decodeDoc`. Building the gate validates the whole page once.

If the stored page is invalid, it is **repaired, not refused**. A refusal would make the page permanently unusable:
- Blocks that fail validation are removed.
- Duplicate ids are given fresh ids.
- The original state goes into `page_history`, flagged `repaired` (since M5 PR 4, of the kind `repair`).
- An alert is logged.
- The repair is applied as one server update, written through the normal path.

Bytes that don't decode, or history that is missing, can't be repaired. The page is then refused with an alert, and the stored data is left untouched.

**Compact** (READ COMMITTED, one transaction):

1. `SELECT … FOR UPDATE` the `page_body` row, which serializes compactors.
2. Read the `seq` values of the page's update rows, ids only.
3. Check the holder epoch, then write `Y.encodeStateAsUpdate(liveDoc)` as the snapshot (garbage collection on). The live document contains every row it reads: it loaded every row that existed when it took the epoch, and since then only it can write. This avoids decoding the rows, which is CPU the event loop would pay for.
4. `DELETE FROM page_update WHERE seq = ANY($seqs)`: exactly the rows read.

The snapshot has no high-water mark, and load replays every remaining row. A row whose `bigserial` commits out of order is never orphaned, and replaying a row the snapshot already contains is a no-op in Yjs.

**When to compact:** after 100 rows since the last compaction, after 5 minutes without changes, and on unload. Encoding is synchronous CPU, about 5–10 ms on 5,000 blocks; the benchmark measures its effect on keystroke latency for other pages.

**History.** After a compaction, if the page's newest history row is older than 10 minutes, the new snapshot is also stored in `page_history` with `expires_at` = now + 30 days. `pruneHistory()` deletes expired rows on a schedule.

**Durability, stated precisely.** An update is applied and broadcast before its row is written:
- If the server is killed in between, the server loses the update. The originating client still has it and re-sends it when it reconnects (SyncStep2, or the resync path in 1.2 step 3). The client shows "saved" only after the persisted acknowledgement.
- An edit is truly lost only if the server and the originating client both lose it before it is written.
- While Postgres is down, the window grows. Unwritten updates are held in memory, and the persisted acknowledgement stops, so clients show "not saved".

The pass criterion is: no edit lost that was committed to Postgres, and no edit lost that the originating client still holds.

### 1.5 Multiplexing

Clients use one `HocuspocusProviderWebsocket` shared by all `HocuspocusProvider`s, one per open page. The server sees one websocket and one `Connection` per page. `maxPendingDocuments` (default 100) caps pages per socket and is configured explicitly.

### 1.6 Out of scope

- Several server instances per page (the Redis extension), because relayed messages skip `beforeSync`. Pages are sharded so one process holds a page, and epoch fencing enforces it.
- Comments anchored to block ids that a repair re-assigns: the repair records the old-to-new id mapping in its history entry, so M1 can re-anchor comments.
- Awareness rules (1.3).
- Legitimate offline edits larger than 8 MB are rejected. The client needs a split-and-retry path in M1.

### 1.7 Pass criteria, set before measuring

| Measure | Target |
| --- | --- |
| Gate cost of a keystroke, 5,000-block page; in a 5,000-item list; in a 100×20 table | p95 under 2 ms (full validation is about 28 ms) |
| Gate agreement with `fullCheck` | No disagreement across at least 2,000 random edits, including raw Yjs-level attacks |
| Load a 5,000-block page, snapshot plus 100 rows | p95 under 100 ms here; reported on CI too |
| 50 pages over one socket | All synced in under 2 s locally; a rejected page closes alone, and the other 49 keep syncing even if its client keeps typing |
| Server killed (SIGKILL) with uncompacted and unwritten edits | No committed edit lost; unwritten edits recovered from the originating client |
| Compaction racing a late-committing insert | No edit lost |

Also reported: append latency, compaction time, effect of compaction on other pages' keystroke latency, snapshot size before and after, rows per minute of typing, memory per loaded 5,000-block page including the shadow, and rebuild cost after a rejection.

## 2. Test plan

Every test file has positive, negative and edge-case suites (CLAUDE.md); coverage floor 90/90/90/85.

- **`checkNodeLocal` refactor (packages/editor):** the existing `parseDoc` tests keep passing unchanged. New tests cover every rule through `checkNodeLocal` directly.
- **Gate (unit):**
  - *Positive:* typing; inserting, deleting and moving blocks; attribute and mark changes; pasting many blocks; editing inside a 5,000-item list and a large table; an offline SyncStep2 with many edits; two clients' concurrent updates merging; an update the shadow already has.
  - *Negative:*
    - Content: an unknown node type; a node in the wrong place; bad attribute values; an unsafe link; a lone surrogate.
    - Duplicate ids: within one block, across blocks, inside one pasted batch, and via an id attribute change.
    - Structure: an extra root type; a map entry on `body`; formatting items outside text; a subdocument; an undeclared attribute key on a node and on a mark; an object or Y type as an attribute value; a bare text node at the top level.
    - Bytes: garbage; an oversized update; nesting over `MAX_DEPTH`, through an edit deep inside an existing tree.
  - *Edge cases:*
    - An empty page, and deleting every block.
    - A valid update right after a rejection.
    - Re-adding an id that was just deleted, and two blocks swapping ids in one update.
    - A read-only connection that sends an insert and then a delete-only update, after which an editor reuses the deleted id (must be rejected).
    - A rejection while another connection's accepted update is in flight.
    - A second `beforeSync` hook registered after the gate (must not be able to run after accept).
    - A missing gate (fails closed).
    - A forced shadow mismatch, caught by the self-check.
    - The resync path when history is missing.
    - The rate limit kicking in, then expiring.
- **Property test:**
  - Seeded random sequences of editor-level edits, valid and invalid, plus raw Yjs-level attacks: hand-built structs, foreign root types, map entries, format items and subdocuments.
  - The gate's verdict must always equal `fullCheck` on a copy.
  - After every accepted update, the live document must pass `yDocToDoc` and equal the shadow.
  - At least 2,000 cases in CI.
- **Store (Postgres):**
  - *Positive:* create, append, load and compact round trips; history interval and expiry; pruning.
  - *Negative:* a page with no `page_body` row gives a 404; bytes that don't decode, and missing history, are refused and leave the data untouched; an invalid stored page is repaired, with the original kept in history.
  - *Edge cases:* a page with only a snapshot; only rows; a late-committing insert racing a compaction (an insert transaction held open); two concurrent compactions; a load concurrent with a compaction; a new holder fencing the old one; connections killed mid-use.
- **Persistence extension (real Hocuspocus and Postgres):**
  - *Positive:* edits survive a restart; compaction by count, by idle time and on unload; the persisted acknowledgement arrives after the write.
  - *Negative:*
    - A server killed with SIGKILL (child process) loses no committed edit, and the client re-sends unwritten ones, including updates it queued after the crash (the resync path).
    - A failing database retries, the persisted acknowledgement stops, and then both recover.
    - The writer never produces an unhandled rejection.
  - *Edge cases:* an unload is cancelled while writes are pending, then completes; unload and reload with a pending append; a rejected update never reaches the database, the other clients or the persisted acknowledgement; a read-only connection's edit is not stored.
- **Access:**
  - *Negative:* a missing or forged token; no access.
  - *Read-only:* edits are not applied or stored.
  - *Revocation:* revoking while connected closes the connection and later updates are refused.
  - *Expiry:* a token expiring while connected.
- **Multiplexing:**
  - 50 pages over one socket all sync, and the server sees one socket.
  - Edits reach a second client.
  - An invalid update closes only its page, even if its client keeps sending more than 1,000 updates, and the other 49 keep syncing.
- **Added after the second review:**
  - **Gate:**
    - One accepted update gives exactly one broadcast and at most one writer row, and the acknowledgement is still sent.
    - A configuration-level `beforeSync` and an extension hook that throws, both alongside the gate.
    - A cell added to one table row only.
    - An empty `XmlText` in a `tableRow` and in `body`, later filled.
    - Deleting a quote whose nested blocks have ids, then re-adding those ids.
  - **Missing history:**
    - A resync followed by continuous typing, with no loop and no loss.
    - A client withholding history can't affect anyone else's edits or the stored page.
    - Repeated forced resyncs are rate-limited.
  - **Store:**
    - A stale holder's append and compaction are fenced.
    - A load during an old holder's in-flight append sees that row.
    - `pg_terminate_backend` on a connection while the process stays alive.
  - **Persistence:**
    - A delete-only edit isn't reported as saved before it is written.
    - A cancelled unload completes after the writer drains.
    - A client connects during the unload's compaction.
  - **Repair:**
    - Content removed by a repair can be recovered from history, along with its id mapping.
  - **Access:**
    - A viewer is closed at token expiry without sending anything.
- **Benchmarks** (section 1.7), with a message to the wirescry session before running.

## 3. Review

An independent reviewer read the first draft against the Hocuspocus 4.9, Yjs 13.6, y-protocols, y-prosemirror and prosemirror-model source. I re-checked the read-only ordering, the early acknowledgement and the socket termination myself; all three hold. Findings and changes:

| # | Finding | Severity | Change |
| --- | --- | --- | --- |
| 1 | `beforeSync` runs before the read-only check, so a viewer's update would enter the shadow; deletes don't show in state vectors | Blocker | Gate skips read-only connections; self-check compares full snapshots (1.2 steps 0 and 9) |
| 2 | Window between the gate and the live apply: a later hook can throw, apply errors are swallowed, and a rebuild drops accepted-but-unapplied updates | Blocker | Gate applies accepted updates to the live document itself, synchronously, and is the last hook (step 7) |
| 3 | Refusing invalid pages on load can make a page permanently unusable; several paths could store an invalid merge | Blocker | Repair instead of refuse; unload waits for the writer; load in one REPEATABLE READ transaction; advisory lock per page (1.4) |
| 4 | Rejecting pending updates loses the edits that SyncStep2 was supposed to recover | Should fix | Distinct resync close, and the client reconnects (step 3) |
| 5 | Unknown attributes, object values, map entries, format items and subdocuments pass validation unseen | Should fix | Structural rules in the gate and in `fullCheck` (step 4) |
| 6 | A rejected page's client can get the shared socket terminated | Should fix | Client destroys the provider on rejection; test with more than 1,000 updates (1.2) |
| 7 | Validating whole top-level blocks misses 2 ms in big lists and tables | Should fix | Smallest validation unit plus content-expression checks (step 5); benchmarks for big lists and tables |
| 8 | Rejections cost a full rebuild: a denial-of-service lever | Should fix | Rate limit (1.2) |
| 9 | `onChange` isn't synchronous and can produce unhandled rejections; compaction CPU blocks the event loop | Should fix | Writer listens to the document's update event and never throws; compaction encodes the live document and is measured (1.4) |
| 10 | A new page and a lost body both look empty | Should fix | A `page_body` row means the body exists; `createBody` at page creation (1.4) |
| 11 | Access checked only at connect | Should fix | Token expiry in `beforeSync`; `revoke()` (1.3) |
| 12 | "Synced" is acknowledged before the write, and the loss window is unbounded while the database is down | Should fix | Persisted acknowledgement; precise durability statement; SIGKILL test (1.4) |
| 13 | Gates keyed by name; a missing gate fails open | Nit | `WeakMap` by `Document`; fail closed |
| 14 | Throw `{ code, reason }`; set `maxPayload`; `maxPendingDocuments`; server writes skip the id check; isolation levels; Redis skips the gate | Nit | All adopted (1.1, 1.2, 1.4, 1.5, 1.6) |

Confirmed by the review: throwing from `beforeSync` stops both the apply and the broadcast, and closes only that document; `transaction.changed` excludes types created in the transaction; per-block validation plus a page-wide id count is equivalent to `parseDoc` on the whole page; deleting exactly the rows read, with no high-water mark, is safe against out-of-order commits; `decodeDoc` refuses pending history.

### Second review (of the revision)

The same reviewer re-read the revised design. It verified that applying an accepted update inside the hook is a clean no-op for Hocuspocus (Yjs emits no update for an empty transaction), and that element identity survives deletion and garbage collection. Its new findings and the changes made:

| # | Finding | Severity | Change |
| --- | --- | --- | --- |
| 1 | "Lowest priority" doesn't make the gate last: configuration-level hooks run after every extension | Should fix | The gate is the configuration-level `beforeSync`, and re-checks read-only, connection and expiry (1.2 step 7) |
| 2 | A resync close loops: the provider never reconnects a closed document and keeps sending | Blocker | Tolerate pending content in both docs, capped; resync only past the cap; a rebuild copies pending content (1.2 step 3) |
| 3 | The table width rule needs sibling rows | Blocker | Re-check the table on any row or table child change (1.2 step 5) |
| 4 | An empty `XmlText` hides from the content check and fills later | Should fix | Text changes re-run the parent's content match; deltas expanded; empty `body` allowed (1.2 step 5) |
| 5 | Garbage collection runs before the delete set can be mapped back to elements | Should fix | Collect created and deleted elements in `afterTransaction` (1.2 step 6) |
| 6 | A session advisory lock is lost silently when its connection drops; a stale holder could write and a new one compact over it | Should fix | Epoch fencing on `page_body` replaces advisory locks (1.4) |
| 7 | A cancelled unload is never retried | Should fix | The writer triggers the unload once drained; state dropped in `afterUnloadDocument` (1.4) |
| 8 | A persisted acknowledgement based on state vectors can't see deletes | Should fix | Per-page update numbers, "persisted through n" (1.4) |
| 9 | Direct connections mutate in place, so their writes can't be checked | Should fix | Server writes are built on a copy and go through `check` (1.2) |
| 10 | Viewers whose tokens expire keep receiving | Nit | Per-connection expiry timer (1.3) |

The test plan's "added after the second review" list covers each of these.


## 4. Implementation reviews

The same independent reviewer then tried to break the running code, with reproduction scripts, in two rounds. Each finding below has a regression test, and each fix's test was confirmed to fail without the fix.

| Finding | Severity | Fix |
| --- | --- | --- |
| Compaction wrote parked content into the snapshot, after which the page could never load | Blocker | Nothing is parked on the server any more (1.2 step 3) |
| Unvalidated parked content was sent to syncing clients | Blocker | Same |
| One parked update put every editor into a hot resync loop (6,528 resyncs in 2 s) | Blocker | Same; only the sender resyncs, with backoff and a rate limit |
| The gate accepted two marks of one type that full validation refuses; on reload, repair deleted the block | Blocker | Text nodes run ProseMirror's own check; added to the fuzz generator |
| A revocation during page load was lost, and the user received the page | Blocker | Revocation generations, checked in `beforeSync` (including SyncStep1) and in `connected` |
| A connection revoked during load that never sent SyncStep1 still received live edits | Blocker | Same check in `connected` |
| One failed page load permanently stopped a client holding unsaved edits | Blocker | Every refusal carries a code; an uncoded failure means retry |
| Quadratic CPU on very deep hostile updates | Should fix | Memoized depth; 16,000 levels rejected in about 10 ms instead of 1.4 s |
| A deleted page's writer retried forever | Should fix | Page-not-found is terminal; clients are closed with 4404 |
| A client revoked while offline, or with a cached copy, kept the content | Should fix | A 4403 refusal purges any local content |
| Repair overflowed the stack on very deep stored pages | Should fix | Reported as corrupt, with an alert; data left untouched |
| Backoff reset before the server had accepted the client's state | Should fix | Reset only on an accepted note |

My first fix for the parking bugs was itself wrong: it kept parked updates in a buffer, but Hocuspocus still applied them after the hook returned. The reviewer's scripts caught it, which is why the design now refuses them outright.

The tests also found: Yjs keeps parked content in its V2 encoding; the store returned dead connections to the pool; `detach()` sends a close message that the server replays onto the next connection; and Hocuspocus's `destroy()` leaves upgraded sockets open.

## 5. Results

Node 26, Apple M4 Pro, Postgres 17 in Docker, localhost, quiet machine (load about 2, coordinated with another session). 40 runs unless noted; keystrokes are 200 samples.

| Measure | Target | Median (ms) | p95 (ms) | Result |
| --- | --- | --- | --- | --- |
| Gate: keystroke on a 5,000-block page | p95 < 2 | 0.3 | 0.4 | Pass |
| Gate: keystroke in one 5,000-item list | p95 < 2 | 0.2 | 0.2 | Pass |
| Gate: keystroke in a 100×20 table | p95 < 2 | under 0.1 | under 0.1 | Pass |
| Full validation, for comparison | | 14.6 | 18.4 | |
| Load 5,000 blocks + 100 log rows, validated, gate built | p95 < 100 | 66.7 | 98.3 | **Marginal** (107 in a 10-run sample) |
| 50 pages over one socket, all synced | < 2,000 | 53.3 | 64.1 | Pass |
| An edit on each of 50 pages, all in Postgres | | 21.3 | 21.9 | |
| Append one update to the log | | 0.9 | 1.2 | |
| Rejection, including shadow rebuild | | 22.9 | 28.3 | |
| Encode a snapshot (blocks the event loop) | | 4.1 | 4.9 | |
| Compact 100 rows (one run) | | 45.7 | | |

- **Memory:** a loaded 5,000-block page takes about 17 MB, and the gate's shadow and index add about 18 MB, so the gate **doubles** memory per loaded page.
- **Log growth:** steady typing at one key per 10 ms produced one row per keystroke (200 rows for 200 keys), because each insert finishes before the next key. Batching only helps under bursts or a slow database. The 100-row compaction trigger is what bounds the log.
- **Snapshot:** 928 KB for the 5,000-block page.
- **Correctness criteria:** the gate agreed with full validation on all random edits (4,000 single edits, 1,000 from stale clients, 300 out-of-order pairs); no committed edit was lost after SIGKILL; unwritten edits were recovered from the client; a compaction racing a late-committing insert lost nothing; a rejected page closed alone while the other 49 kept saving.

## 6. Limits of this spike

- Server timings are one machine over localhost. Load time is at the edge of its target, so production should measure it and could validate less on load (a page written through the gate is already valid).
- One process per page. Relayed messages from the Redis extension skip `beforeSync`, so multi-instance fan-out needs its own design.
- Awareness (presence) isn't gated: any connected client, including a viewer, can publish arbitrary presence, and a connection revoked during load can receive current presence once before it is closed. M1 must derive presence identity from the authenticated context.
- A client whose own document contains unresolvable pending content can't save: it resyncs with backoff until the rate limit stops it. Our clients don't produce this, because the server no longer sends such content, but M1 needs a user-visible recovery path.
- Offline edits over 8 MB are refused. M1 needs split-and-retry.
- The repair path removes whole invalid blocks and keeps the original in history; re-anchoring comments to renamed ids is M1 work.
