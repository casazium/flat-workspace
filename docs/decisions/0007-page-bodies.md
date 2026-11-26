# 0007: Page bodies: Hocuspocus with our own log, compaction and update gate

- Status: accepted
- Date: 2026-11-22
- Evidence: [docs/spikes/spike-c-page-bodies.md](../spikes/spike-c-page-bodies.md), `spikes/page-bodies` (now `apps/sync`, M1)

## Context

Page bodies are Yjs documents in our schema. The proposal requires an update log compacted into snapshots, history with an expiry, access checks on every document connection, and many pages over one socket. Spike A's server could only detect invalid client updates after they had spread.

## Options

| Option | License (checked where) | For | Against |
| --- | --- | --- | --- |
| Hocuspocus 4.9 + our log, compaction and gate | MIT (`pnpm license-audit`) | Multiplexing, auth and sync protocol are done; hooks allow rejection before apply | We own persistence and validation code |
| Hocuspocus stock database extension | MIT | Almost no code | Writes full state after a debounce, keeps no log, doesn't validate |
| Validate the whole page on each update | n/a | Simple | About 15 ms per keystroke on a 5,000-block page, on the server's event loop |

## Decision

**Hocuspocus 4.9 with our own persistence and an incremental update gate:**

- The gate validates only what an update touched, against a shadow copy, and applies accepted updates to the live document itself. A keystroke costs 0.3 ms on a 5,000-block page, and a property test holds it equal to full validation.
- An update with missing history is refused with a resync. Nothing unvalidated is ever held in the live document.
- Postgres holds a snapshot per page plus an append-only log. Compaction deletes exactly the rows it read.
- One writer per page, fenced by an epoch on the page row.
- "Saved" is reported from a persisted acknowledgement, because Hocuspocus's own acknowledgement precedes the write.

## Conditions this decision comes with

1. **Every server path that changes a body goes through the gate.** Direct connections are not used.
2. **The gate must stay the configuration-level `beforeSync` hook**, so no later hook can throw after an update is live.
3. **Budget memory:** the shadow doubles memory per loaded page (about 35 MB for a 5,000-block page). Unload idle pages, and measure before sizing servers.
4. **Measure load time in production.** It is at the edge of its 100 ms target here (p95 98–107 ms).
5. **M1 follow-ups:** presence identity from the authenticated context; recovery for a client with unresolvable local content; split-and-retry for offline edits over 8 MB; re-anchoring comments after a repair.
   - Update, 2026-11-26 (M1 step 8b): recovery is built. When the server refuses what a device holds, or a page's update is over the limit, the client keeps that text for the person to download or copy and reloads the page from the server.
   - The client now stops a page that sends an oversized update, where before it resent it forever.
   - **Split-and-retry is closed by the product owner:** recovery covers the 8 MB case for M1, since nothing typed is lost. Revisit if real use produces offline edits that large.

## Consequences

We own a security-relevant validator and a persistence layer, covered by fuzzing, crash tests and race tests. Upgrades to Hocuspocus or Yjs must rerun them, because the design relies on hook order and on Yjs's update format.

Revisit if Hocuspocus changes when `beforeSync` runs, if memory per page becomes the limit, or if we need several server instances per page, because relayed messages skip the gate.
