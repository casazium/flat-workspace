import pg from "pg";
import * as Y from "yjs";
import { HISTORY_INTERVAL_MS, keepAgentAfter, keepAgentBefore, keepVersion, leaveUnkept, type KeepOptions } from "./history.ts";
import type { Credit, Span } from "./writer.ts";

/**
 * Page-body storage in Postgres (design 1.4): a snapshot per page plus an append-only log of Yjs updates,
 * compacted into the snapshot. One holder per page, fenced by an epoch on the page_body row. The tables are created by
 * `@workspace/db`'s migrations; a body belongs to a page row in `app.page`.
 */

export { databaseUrl, DEFAULT_DATABASE_URL, migrate, newPool } from "@workspace/db";

export class PageNotFound extends Error {
  override name = "PageNotFound";
}

/** This process no longer holds the page: another loaded it since. */
export class Fenced extends Error {
  override name = "Fenced";
}

const isConnectionError = (error: unknown): boolean =>
  error instanceof Error && /terminat|ECONNRESET|ECONNREFUSED|Connection terminated|not queryable/i.test(error.message);

async function tx<T>(pool: pg.Pool, isolation: "READ COMMITTED" | "REPEATABLE READ", fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // If even ROLLBACK fails, the connection is dead: release it as broken so the pool discards it
      // instead of handing it to the next caller.
      await client.query("ROLLBACK").catch((e: Error) => {
        broken = e;
      });
      throw error;
    }
  } catch (error) {
    broken ??= isConnectionError(error) ? (error as Error) : undefined;
    throw error;
  } finally {
    client.release(broken);
  }
}

const requireId = (pageId: string) => {
  if (typeof pageId !== "string" || pageId.trim().length === 0) throw new RangeError("pageId must be a non-blank string");
};

/**
 * Create a page's body with its first snapshot. Returns false if the body already exists (left untouched), and throws
 * PageNotFound if there is no page row for it.
 */
export async function createBody(pool: pg.Pool, pageId: string, snapshot: Uint8Array): Promise<boolean> {
  requireId(pageId);
  try {
    const res = await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT DO NOTHING", [pageId, snapshot]);
    return res.rowCount === 1;
  } catch (error) {
    // A body belongs to a page row; without one there is no page.
    if ((error as { code?: string }).code === "23503") throw new PageNotFound(`page ${pageId} doesn't exist`);
    throw error;
  }
}

/**
 * Become the page's holder: bump its epoch and return the new value. The bump waits for in-flight appends
 * (they hold FOR SHARE on the row), so a load that follows sees every row the previous holder wrote.
 */
export async function acquire(pool: pg.Pool, pageId: string): Promise<number> {
  requireId(pageId);
  const res = await pool.query<{ holder_epoch: string }>(
    "UPDATE page_bodies.page_body SET holder_epoch = holder_epoch + 1 WHERE page_id = $1 RETURNING holder_epoch",
    [pageId],
  );
  if (res.rowCount !== 1) throw new PageNotFound(`page ${pageId} has no body`);
  return Number(res.rows[0]!.holder_epoch);
}

/** `authors`: who wrote each Yjs client's items, in clock order for each client (migration 0022). */
export type Stored = { snapshot: Uint8Array; updates: Uint8Array[]; seqs: number[]; authors: Span[] };

/** Read the snapshot and every logged update, in order, from one consistent view. */
export async function load(pool: pg.Pool, pageId: string): Promise<Stored> {
  requireId(pageId);
  return tx(pool, "REPEATABLE READ", async (c) => {
    const body = await c.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
    if (body.rowCount !== 1) throw new PageNotFound(`page ${pageId} has no body`);
    const rows = await c.query<{ seq: string; update: Buffer }>("SELECT seq, update FROM page_bodies.page_update WHERE page_id = $1 ORDER BY seq", [pageId]);
    const authors = await c.query<{ client_id: string; from_clock: string; user_id: string }>("SELECT client_id, from_clock, user_id FROM page_bodies.page_author WHERE page_id = $1 ORDER BY client_id, from_clock", [pageId]);
    return {
      authors: authors.rows.map((a) => ({ client: Number(a.client_id), clock: Number(a.from_clock), user: a.user_id })),
      snapshot: new Uint8Array(body.rows[0]!.snapshot),
      updates: rows.rows.map((r) => new Uint8Array(r.update)),
      seqs: rows.rows.map((r) => Number(r.seq)),
    };
  });
}

/**
 * Lock a page's body to change it, for the rest of the transaction. The page first (decision 0157): changing the body's
 * row twice makes Postgres lock its page, and whoever deletes the page holds that and wants the body. A page can still
 * be renamed, moved or trashed meanwhile.
 */
async function lockBody(c: pg.PoolClient, pageId: string) {
  await c.query("SELECT 1 FROM app.page WHERE id = $1 FOR KEY SHARE", [pageId]);
  return c.query<{ holder_epoch: string }>("SELECT holder_epoch FROM page_bodies.page_body WHERE page_id = $1 FOR UPDATE", [pageId]);
}

/** Check the caller still holds the page, locking its body in the given mode for the rest of the transaction. */
export async function checkEpoch(c: pg.PoolClient, pageId: string, epoch: number, mode: "SHARE" | "UPDATE"): Promise<void> {
  const res = mode === "UPDATE" ? await lockBody(c, pageId) : await c.query<{ holder_epoch: string }>("SELECT holder_epoch FROM page_bodies.page_body WHERE page_id = $1 FOR SHARE", [pageId]);
  if (res.rowCount !== 1) throw new PageNotFound(`page ${pageId} has no body`);
  if (Number(res.rows[0]!.holder_epoch) !== epoch) throw new Fenced(`page ${pageId} is held by epoch ${res.rows[0]!.holder_epoch}, not ${epoch}`);
}

/**
 * Append one update to the page's log with who sent it, if the caller still holds the page. Returns the row's seq. The
 * Yjs clients its sender is newly the author of are recorded with it, so a stored item's author is always known.
 */
export async function append(pool: pg.Pool, pageId: string, epoch: number, update: Uint8Array, credit: Credit = { author: null, spans: [] }, keep: KeepOptions = {}): Promise<number> {
  requireId(pageId);
  if (!(update instanceof Uint8Array) || update.length === 0) throw new RangeError("update must be non-empty bytes");
  return tx(pool, "READ COMMITTED", async (c) => {
    await checkEpoch(c, pageId, epoch, credit.before === undefined ? "SHARE" : "UPDATE");
    // The page as it was before this update goes into its history with it, or neither does (M5 PR 4). An agent's
    // change keeps what people wrote before it, then the page after it (M6 PR 2b).
    const before = credit.before;
    if (before?.kind === "agent") await keepAgentBefore(c, pageId, before.snapshot, keep);
    else if (before !== undefined) await keepVersion(c, pageId, before.kind, before.snapshot, keep);
    const res = await c.query<{ seq: string }>("INSERT INTO page_bodies.page_update (page_id, update, author_id) VALUES ($1, $2, $3) RETURNING seq", [pageId, update, credit.author]);
    if (before?.kind === "agent") await keepAgentAfter(c, pageId, Y.mergeUpdates([before.snapshot, update]), Number(res.rows[0]!.seq), credit.author, before.agent, keep);
    if (credit.spans.length > 0) {
      await c.query(
        `INSERT INTO page_bodies.page_author (page_id, client_id, from_clock, user_id)
         SELECT $1, c, k, u FROM unnest($2::bigint[], $3::bigint[], $4::text[]) AS t(c, k, u) ON CONFLICT (page_id, client_id, from_clock) DO UPDATE SET user_id = EXCLUDED.user_id`,
        [pageId, credit.spans.map((s) => s.client), credit.spans.map((s) => s.clock), credit.spans.map((s) => s.user)],
      );
    }
    return Number(res.rows[0]!.seq);
  });
}

export type CompactOptions = KeepOptions;
export type Compaction = { rowsMerged: number; snapshotBytes: number; historyTaken: boolean };

/**
 * Replace the page's snapshot and delete exactly the log rows that existed when compaction started.
 * `snapshot` is called after those rows are read, under the row lock, and must include all of them (the
 * holder's live document does: it loaded every earlier row and wrote every later one). No high-water mark:
 * rows committed out of order are never orphaned, and replaying a row the snapshot contains is a no-op.
 */
export async function compact(pool: pg.Pool, pageId: string, epoch: number, snapshot: () => Uint8Array, opts: CompactOptions = {}): Promise<Compaction> {
  requireId(pageId);
  const historyIntervalMs = opts.historyIntervalMs ?? HISTORY_INTERVAL_MS;
  return tx(pool, "READ COMMITTED", async (c) => {
    await checkEpoch(c, pageId, epoch, "UPDATE");
    const rows = await c.query<{ seq: string }>("SELECT seq FROM page_bodies.page_update WHERE page_id = $1", [pageId]);
    const seqs = rows.rows.map((r) => r.seq);
    const bytes = snapshot();
    const recent = await c.query(
      "SELECT 1 FROM page_bodies.page_history WHERE page_id = $1 AND kind <> 'repair' AND taken_at > clock_timestamp() - make_interval(secs => $2::double precision / 1000)",
      [pageId, historyIntervalMs],
    );
    const historyTaken = recent.rowCount === 0;
    // Before the snapshot is replaced: what it held may be due a version of its own.
    if (historyTaken) await keepVersion(c, pageId, "edits", bytes, opts);
    else if (seqs.length > 0) await leaveUnkept(c, pageId);
    await c.query("UPDATE page_bodies.page_body SET snapshot = $2, compacted_at = now() WHERE page_id = $1", [pageId, bytes]);
    if (seqs.length > 0) await c.query("DELETE FROM page_bodies.page_update WHERE seq = ANY($1::bigint[])", [seqs]);
    return { rowsMerged: seqs.length, snapshotBytes: bytes.length, historyTaken };
  });
}

/** Keep a copy of the page as it was before a repair, with what the repair did. */
export async function recordRepair(pool: pg.Pool, pageId: string, original: Uint8Array, note: object, opts: KeepOptions = {}): Promise<void> {
  requireId(pageId);
  await tx(pool, "READ COMMITTED", async (c) => {
    await lockBody(c, pageId);
    await keepVersion(c, pageId, "repair", original, opts, note);
  });
}

/** Rows currently in a page's log (for tests and monitoring). */
export async function logLength(pool: pg.Pool, pageId: string): Promise<number> {
  const res = await pool.query<{ n: string }>("SELECT count(*) AS n FROM page_bodies.page_update WHERE page_id = $1", [pageId]);
  return Number(res.rows[0]!.n);
}

