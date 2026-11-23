import pg from "pg";

/**
 * Page-body storage in Postgres (design 1.4): a snapshot per page plus an append-only log of Yjs updates,
 * compacted into the snapshot. One holder per page, fenced by an epoch on the page_body row.
 */

export const DEFAULT_DATABASE_URL = "postgres://spike:spike-local-only@127.0.0.1:54329/app";
export const databaseUrl = (env: NodeJS.ProcessEnv = process.env): string => env["DATABASE_URL"] ?? DEFAULT_DATABASE_URL;

export class PageNotFound extends Error {
  override name = "PageNotFound";
}

/** This process no longer holds the page: another loaded it since. */
export class Fenced extends Error {
  override name = "Fenced";
}

const MIGRATION = `
CREATE SCHEMA IF NOT EXISTS page_bodies;
CREATE TABLE IF NOT EXISTS page_bodies.page_body (
  page_id      text PRIMARY KEY CHECK (length(trim(page_id)) > 0),
  snapshot     bytea NOT NULL,
  compacted_at timestamptz NOT NULL DEFAULT now(),
  holder_epoch bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS page_bodies.page_update (
  seq        bigserial PRIMARY KEY,
  page_id    text NOT NULL REFERENCES page_bodies.page_body (page_id) ON DELETE CASCADE,
  update     bytea NOT NULL CHECK (length(update) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS page_update_page ON page_bodies.page_update (page_id, seq);
CREATE TABLE IF NOT EXISTS page_bodies.page_history (
  page_id    text NOT NULL REFERENCES page_bodies.page_body (page_id) ON DELETE CASCADE,
  taken_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot   bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  repaired   boolean NOT NULL DEFAULT false,
  note       jsonb,
  PRIMARY KEY (page_id, taken_at)
);
`;

/** Create the schema if it doesn't exist. Safe to run concurrently and repeatedly. */
export async function migrate(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    // Serialize concurrent migrations: CREATE ... IF NOT EXISTS can still race on the catalog.
    await client.query("SELECT pg_advisory_lock(hashtext('page_bodies.migrate'))");
    try {
      await client.query(MIGRATION);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('page_bodies.migrate'))");
    }
  } finally {
    client.release();
  }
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

/** Create a page's body with its first snapshot. Returns false if the body already exists (left untouched). */
export async function createBody(pool: pg.Pool, pageId: string, snapshot: Uint8Array): Promise<boolean> {
  requireId(pageId);
  const res = await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT DO NOTHING", [pageId, snapshot]);
  return res.rowCount === 1;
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

export type Stored = { snapshot: Uint8Array; updates: Uint8Array[]; seqs: number[] };

/** Read the snapshot and every logged update, in order, from one consistent view. */
export async function load(pool: pg.Pool, pageId: string): Promise<Stored> {
  requireId(pageId);
  return tx(pool, "REPEATABLE READ", async (c) => {
    const body = await c.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
    if (body.rowCount !== 1) throw new PageNotFound(`page ${pageId} has no body`);
    const rows = await c.query<{ seq: string; update: Buffer }>("SELECT seq, update FROM page_bodies.page_update WHERE page_id = $1 ORDER BY seq", [pageId]);
    return {
      snapshot: new Uint8Array(body.rows[0]!.snapshot),
      updates: rows.rows.map((r) => new Uint8Array(r.update)),
      seqs: rows.rows.map((r) => Number(r.seq)),
    };
  });
}

/** Check the caller still holds the page, locking the row in the given mode for the rest of the transaction. */
async function checkEpoch(c: pg.PoolClient, pageId: string, epoch: number, mode: "SHARE" | "UPDATE"): Promise<void> {
  const res = await c.query<{ holder_epoch: string }>(`SELECT holder_epoch FROM page_bodies.page_body WHERE page_id = $1 FOR ${mode}`, [pageId]);
  if (res.rowCount !== 1) throw new PageNotFound(`page ${pageId} has no body`);
  if (Number(res.rows[0]!.holder_epoch) !== epoch) throw new Fenced(`page ${pageId} is held by epoch ${res.rows[0]!.holder_epoch}, not ${epoch}`);
}

/** Append one update to the page's log, if the caller still holds the page. Returns the row's seq. */
export async function append(pool: pg.Pool, pageId: string, epoch: number, update: Uint8Array): Promise<number> {
  requireId(pageId);
  if (!(update instanceof Uint8Array) || update.length === 0) throw new RangeError("update must be non-empty bytes");
  return tx(pool, "READ COMMITTED", async (c) => {
    await checkEpoch(c, pageId, epoch, "SHARE");
    const res = await c.query<{ seq: string }>("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2) RETURNING seq", [pageId, update]);
    return Number(res.rows[0]!.seq);
  });
}

export type CompactOptions = { historyIntervalMs?: number; retentionMs?: number };
export type Compaction = { rowsMerged: number; snapshotBytes: number; historyTaken: boolean };

const DAY = 24 * 60 * 60 * 1000;

/**
 * Replace the page's snapshot and delete exactly the log rows that existed when compaction started.
 * `snapshot` is called after those rows are read, under the row lock, and must include all of them (the
 * holder's live document does: it loaded every earlier row and wrote every later one). No high-water mark:
 * rows committed out of order are never orphaned, and replaying a row the snapshot contains is a no-op.
 */
export async function compact(pool: pg.Pool, pageId: string, epoch: number, snapshot: () => Uint8Array, opts: CompactOptions = {}): Promise<Compaction> {
  requireId(pageId);
  const historyIntervalMs = opts.historyIntervalMs ?? 10 * 60 * 1000;
  const retentionMs = opts.retentionMs ?? 30 * DAY;
  return tx(pool, "READ COMMITTED", async (c) => {
    await checkEpoch(c, pageId, epoch, "UPDATE");
    const rows = await c.query<{ seq: string }>("SELECT seq FROM page_bodies.page_update WHERE page_id = $1", [pageId]);
    const seqs = rows.rows.map((r) => r.seq);
    const bytes = snapshot();
    await c.query("UPDATE page_bodies.page_body SET snapshot = $2, compacted_at = now() WHERE page_id = $1", [pageId, bytes]);
    if (seqs.length > 0) await c.query("DELETE FROM page_bodies.page_update WHERE seq = ANY($1::bigint[])", [seqs]);
    const recent = await c.query(
      "SELECT 1 FROM page_bodies.page_history WHERE page_id = $1 AND NOT repaired AND taken_at > clock_timestamp() - make_interval(secs => $2::double precision / 1000)",
      [pageId, historyIntervalMs],
    );
    const historyTaken = recent.rowCount === 0;
    if (historyTaken) {
      await c.query(
        "INSERT INTO page_bodies.page_history (page_id, snapshot, expires_at) VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3::double precision / 1000))",
        [pageId, bytes, retentionMs],
      );
    }
    return { rowsMerged: seqs.length, snapshotBytes: bytes.length, historyTaken };
  });
}

/** Keep a copy of the page as it was before a repair, with what the repair did. */
export async function recordRepair(pool: pg.Pool, pageId: string, original: Uint8Array, note: object, retentionMs = 90 * DAY): Promise<void> {
  requireId(pageId);
  await pool.query(
    "INSERT INTO page_bodies.page_history (page_id, snapshot, expires_at, repaired, note) VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3::double precision / 1000), true, $4)",
    [pageId, original, retentionMs, JSON.stringify(note)],
  );
}

export type HistoryEntry = { takenAt: Date; expiresAt: Date; repaired: boolean; note: unknown; snapshot: Uint8Array };

export async function history(pool: pg.Pool, pageId: string): Promise<HistoryEntry[]> {
  const res = await pool.query<{ taken_at: Date; expires_at: Date; repaired: boolean; note: unknown; snapshot: Buffer }>(
    "SELECT taken_at, expires_at, repaired, note, snapshot FROM page_bodies.page_history WHERE page_id = $1 ORDER BY taken_at",
    [pageId],
  );
  return res.rows.map((r) => ({ takenAt: r.taken_at, expiresAt: r.expires_at, repaired: r.repaired, note: r.note, snapshot: new Uint8Array(r.snapshot) }));
}

/** Delete expired history. Returns the number of rows removed. */
export async function pruneHistory(pool: pg.Pool): Promise<number> {
  const res = await pool.query("DELETE FROM page_bodies.page_history WHERE expires_at <= clock_timestamp()");
  return res.rowCount ?? 0;
}

/** Rows currently in a page's log (for tests and monitoring). */
export async function logLength(pool: pg.Pool, pageId: string): Promise<number> {
  const res = await pool.query<{ n: string }>("SELECT count(*) AS n FROM page_bodies.page_update WHERE page_id = $1", [pageId]);
  return Number(res.rows[0]!.n);
}

export const newPool = (url = databaseUrl(), max = 8): pg.Pool => new pg.Pool({ connectionString: url, max });
