import { writeFile } from "node:fs/promises";
import type pg from "pg";

/**
 * Keeping PowerSync's bucket storage small (M2 PR 9c; decision 0025). PowerSync keeps every operation on a bucket until
 * it is compacted, and a fresh device downloads all of them, so first sync slows as history grows (decision 0006,
 * condition 1). Compaction is PowerSync's own `compact` command, run nightly by the deployments' `powersync-compact`
 * service: its code is under a license we don't take into ours, so this module only reads PowerSync's storage tables
 * and writes our own rows. It:
 *
 * - measures operations per live row, for the log and `GET /api/health`;
 * - defragments. Compaction folds a bucket's history into one CLEAR only up to its oldest live row, so churn behind a
 *   row that never changes stays (800,000 operations in M2 PR 2). Rewriting the bucket's live rows moves them to the
 *   end, and the next compaction folds everything before them.
 *
 * It reads PowerSync's storage tables (`powersync.sync_rules`, `powersync.bucket_data`) as PowerSync 1.32.4 lays them
 * out; the image is pinned by digest, and the tests run against it.
 */

/** A bucket's operations, its live rows, and the operations compaction can't fold because they follow a live row. */
export type BucketStats = { bucket: string; operations: number; liveRows: number; stuck: number };
export type StorageSummary = {
  buckets: number;
  operations: number;
  liveRows: number;
  /** Operations per live row; null with no live rows. Near 1 after compaction when nothing is stuck. */
  opsPerRow: number | null;
  stuck: number;
  fragmentedBuckets: number;
  measuredAt: string;
};

/**
 * A bucket is defragmented when its stuck operations outnumber its live rows, and there are over this many: rewriting
 * makes every device holding the bucket download its rows again, which a few hundred stuck operations don't justify.
 */
export const MIN_STUCK = 1_000;
/** Buckets rewritten per run, most stuck first; the rest wait for the next night. */
export const MAX_BUCKETS_PER_RUN = 50;

/**
 * The client tables the streams fill (powersync/sync-config.yaml), and how to rewrite a row of each without changing
 * it: the table, its key, and a column no trigger watches (migrations 0005-0007 watch ids, scope, owners and removal).
 */
export const SYNCED_TABLES: Record<string, { table: string; key: string; touch: string; copies?: string }> = {
  workspace: { table: "app.workspace", key: "id", touch: "name" },
  workspace_member: { table: "app.workspace_member", key: "id", touch: "role" },
  // A person's name reaches workspaces' buckets as a copy on their memberships (migration 0014). A trigger rewrites
  // every copy whenever the profile is written, so touching the profile rewrites the copies too.
  profile: { table: "app.profile", key: "user_id", touch: "name", copies: "app.workspace_member" },
  legacy_member: { table: "app.legacy_member", key: "id", touch: "name" },
  page: { table: "app.page", key: "id", touch: "title" },
  page_share: { table: "app.page_share", key: "id", touch: "level" },
  guest_page: { table: "app.guest_page", key: "id", touch: "trashed_at" },
  // Read only by the streams' subqueries, for guests' links (migration 0016); its triggers watch inserts and deletes.
  guest_relation: { table: "app.guest_relation", key: "id", touch: "workspace_id" },
  formula_graph_status: { table: "app.formula_graph_status", key: "id", touch: "workspace_id" },
  page_link: { table: "app.page_link", key: "id", touch: "created_at" },
  // Databases (M3 PR 2, migration 0015). Their triggers watch database_id and the copied section columns, never these.
  database_property: { table: "app.database_property", key: "id", touch: "position" },
  formula_definition: { table: "app.formula_definition", key: "id", touch: "source" },
  database_view: { table: "app.database_view", key: "id", touch: "position" },
  row_values: { table: "app.row_values", key: "id", touch: "cells" },
  relation_edge: { table: "app.relation_edge", key: "id", touch: "created_at" },
  property_conflicts: { table: "app.property_conflicts", key: "id", touch: "created_at" },
  // Comments (M5 PR 1, migration 0021). Writing a thread or comment rewrites guests' copies of it, so touching it
  // rewrites those too.
  comment_thread: { table: "app.comment_thread", key: "id", touch: "created_at", copies: "app.guest_comment_thread" },
  comment: { table: "app.comment", key: "id", touch: "created_at", copies: "app.guest_comment" },
  // The inbox (M5 PR 2, migration 0022): no trigger watches it.
  notification: { table: "app.notification", key: "id", touch: "created_at" },
  notification_setting: { table: "app.notification_setting", key: "id", touch: "updated_at" },
  favorite: { table: "app.favorite", key: "id", touch: "created_at" },
};

/**
 * Rows written to databases' tables (an import, a paste, a bulk edit) after which defragmentation runs soon rather than
 * at night, then asks for a compaction (M3 PR 2). A database's rows share its workspace's bucket, behind the
 * workspace's own row, so their churn is stuck until defragmented, and a fresh device downloads all of it: 12 s for a
 * 100-row database's first sync in M3 PR 1, and 30 ms once compacted (spike log, section 10).
 */
export const BULK_ROWS = 1_000;
/** How long after the bulk writes that run waits, so one import's many uploads are taken together. */
export const BULK_DELAY_MS = 5 * 60_000;
/**
 * A first measure that fails is tried again this often, at most STARTUP_TRIES times. On a fresh deployment the server
 * can start before PowerSync has made its storage tables; without a retry, /api/health would show no figure until the
 * next day's measure.
 */
export const STARTUP_RETRY_MS = 60_000;
export const STARTUP_TRIES = 60;

/** Two defragmentations at once would rewrite the same rows twice. */
const LOCK = "hashtext('flat-workspace.defragment')";

/**
 * This module signs in as PowerSync's storage role, which plans without hash joins (decision 0209). The measure joins
 * every operation to its bucket's figures, and without one compares each with every bucket. Only `work` gets them back.
 */
async function withHashJoins<T>(storage: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await storage.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL enable_hashjoin = on");
    const done = await work(client);
    await client.query("COMMIT");
    return done;
  } catch (error) {
    // A connection that is gone can't roll back; the pool lets go of it, and what failed first is what to tell.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Each bucket's counts under the active sync rules, from PowerSync's storage. A row is live when its latest operation
 * is a PUT; compaction turns earlier ones into MOVEs, which have no row.
 */
export async function measureBuckets(storage: pg.Pool, only?: readonly string[]): Promise<BucketStats[]> {
  const active = await storage.query<{ id: number }>("SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE' ORDER BY id DESC LIMIT 1");
  if (active.rowCount === 0) return [];
  const result = await withHashJoins(storage, (client) => client.query<{ bucket: string; operations: string; live_rows: string; stuck: string }>(
    `WITH ops AS (
       SELECT bucket_name, op_id, op, table_name, row_id FROM powersync.bucket_data
        WHERE group_id = $1 AND ($2::text[] IS NULL OR bucket_name = ANY($2))
     ), latest AS (
       SELECT DISTINCT ON (bucket_name, table_name, row_id) bucket_name, op_id, op FROM ops
        WHERE op IN ('PUT', 'REMOVE') ORDER BY bucket_name, table_name, row_id, op_id DESC
     ), live AS (
       SELECT bucket_name, count(*) AS live_rows, min(op_id) AS first_live FROM latest WHERE op = 'PUT' GROUP BY bucket_name
     )
     SELECT ops.bucket_name AS bucket, count(*) AS operations, coalesce(max(live.live_rows), 0) AS live_rows,
            count(*) FILTER (WHERE ops.op_id > live.first_live) - coalesce(max(live.live_rows), 0) + 1 AS stuck
       FROM ops LEFT JOIN live USING (bucket_name)
      GROUP BY ops.bucket_name ORDER BY ops.bucket_name`,
    [active.rows[0]!.id, only ?? null],
  ));
  return result.rows.map((row) => {
    const liveRows = Number(row.live_rows);
    // Without live rows, compaction can fold everything: nothing is stuck.
    return { bucket: row.bucket, operations: Number(row.operations), liveRows, stuck: liveRows === 0 ? 0 : Math.max(0, Number(row.stuck)) };
  });
}

export function isFragmented(stats: BucketStats): boolean {
  return stats.stuck > MIN_STUCK && stats.stuck > stats.liveRows;
}

export function summarize(stats: readonly BucketStats[], now: Date = new Date()): StorageSummary {
  const operations = stats.reduce((sum, b) => sum + b.operations, 0);
  const liveRows = stats.reduce((sum, b) => sum + b.liveRows, 0);
  return {
    buckets: stats.length,
    operations,
    liveRows,
    opsPerRow: liveRows === 0 ? null : Math.round((operations / liveRows) * 100) / 100,
    stuck: stats.reduce((sum, b) => sum + b.stuck, 0),
    fragmentedBuckets: stats.filter(isFragmented).length,
    measuredAt: now.toISOString(),
  };
}

/** The live rows of one bucket, by client table, as their latest operations name them. */
async function liveRows(storage: pg.Pool, bucket: string): Promise<Map<string, string[]>> {
  const result = await storage.query<{ table_name: string; row_id: string }>(
    `SELECT table_name, row_id FROM (
       SELECT DISTINCT ON (table_name, row_id) table_name, row_id, op FROM powersync.bucket_data
        WHERE group_id = (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE' ORDER BY id DESC LIMIT 1)
          AND bucket_name = $1 AND op IN ('PUT', 'REMOVE')
        ORDER BY table_name, row_id, op_id DESC
     ) latest WHERE op = 'PUT'`,
    [bucket],
  );
  const rows = new Map<string, string[]>();
  for (const { table_name, row_id } of result.rows) rows.set(table_name, [...(rows.get(table_name) ?? []), row_id]);
  return rows;
}

export type DefragmentResult = { buckets: string[]; rows: number; unknownTables: string[] };

/**
 * Rewrites the live rows of fragmented buckets, most stuck first, each bucket in its own transaction, so that the next
 * compaction folds their history. Answers null when another defragmentation holds the lock. `only` limits it to the
 * named buckets (tests share one PowerSync with other tests).
 */
export async function defragment(
  app: pg.Pool,
  storage: pg.Pool,
  { only, maxBuckets = MAX_BUCKETS_PER_RUN }: { only?: readonly string[]; maxBuckets?: number } = {},
): Promise<DefragmentResult | null> {
  if (!Number.isInteger(maxBuckets) || maxBuckets < 1) throw new RangeError("maxBuckets must be a positive whole number");
  const client = await app.connect();
  try {
    const locked = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(${LOCK}) AS ok`);
    if (!locked.rows[0]!.ok) return null;
    try {
      const fragmented = (await measureBuckets(storage, only))
        .filter(isFragmented)
        .sort((a, b) => b.stuck - a.stuck)
        .slice(0, maxBuckets);
      const done: DefragmentResult = { buckets: [], rows: 0, unknownTables: [] };
      for (const { bucket } of fragmented) {
        const byTable = await liveRows(storage, bucket);
        await client.query("BEGIN");
        try {
          // Tables whose rows have copies elsewhere go first: rewriting them rewrites the copies, and those operations
          // must come before every live row, where compaction folds them, not after.
          const ordered = [...byTable].sort(([a], [b]) => Number(SYNCED_TABLES[b]?.copies !== undefined) - Number(SYNCED_TABLES[a]?.copies !== undefined));
          for (const [name, ids] of ordered) {
            const target = SYNCED_TABLES[name];
            if (target === undefined) {
              if (!done.unknownTables.includes(name)) done.unknownTables.push(name);
              continue;
            }
            // Setting a column to itself writes a new row version, which PowerSync replicates as a fresh PUT.
            const rewritten = await client.query(`UPDATE ${target.table} SET ${target.touch} = ${target.touch} WHERE ${target.key} = ANY($1::text[])`, [ids]);
            done.rows += rewritten.rowCount ?? 0;
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
        done.buckets.push(bucket);
      }
      return done;
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${LOCK})`);
    }
  } finally {
    client.release();
  }
}

/**
 * Milliseconds from `now` until the next `hour`:`minute` UTC, strictly later: at the very minute, the next day's.
 * Defragmentation runs at 02:30 UTC so that PowerSync's nightly compaction at 03:00 folds what it rewrote, and the
 * metric is measured at 04:00, after both.
 */
export function msUntilUtc(hour: number, minute: number, now: Date = new Date()): number {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new RangeError("hour must be 0-23");
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new RangeError("minute must be 0-59");
  const next = new Date(now);
  next.setUTCHours(hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

export type Timer = (ms: number, run: () => void) => () => void;
export const realTimer: Timer = (ms, run) => {
  const handle = setTimeout(run, ms);
  handle.unref();
  return () => clearTimeout(handle);
};
type Log = { info: (message: string) => void; error: (message: string, error: unknown) => void };

export type StorageJobs = {
  /** The last measure, for `GET /api/health`; null until the first one succeeds. */
  latest: () => StorageSummary | null;
  measure: () => Promise<StorageSummary | null>;
  defragment: () => Promise<DefragmentResult | null>;
  /** Counts rows written to databases' tables; past BULK_ROWS, runs `afterBulk` BULK_DELAY_MS later. */
  rowsWritten: (rows: number) => void;
  /** Defragments, then asks for a compaction when there is a compactor to ask. */
  afterBulk: () => Promise<void>;
  stop: () => void;
};

/**
 * Asks the deployment's `powersync-compact` service to compact now: it watches this file (deploy/staging/powersync.sh)
 * and compacts when it is newer than its last run. Only the time it was written matters.
 */
export async function requestCompaction(file: string): Promise<void> {
  await writeFile(file, `${new Date().toISOString()}\n`);
}

/**
 * Measures at once and then daily at 04:00 UTC, and defragments daily at 02:30 UTC, logging each. A failure is logged
 * and the schedule goes on; the last good measure stays. A first measure that fails is retried every minute, for an
 * hour at most, until one succeeds. Several servers may run this: defragmentation takes a lock.
 */
export function startStorageJobs(
  app: pg.Pool,
  storage: pg.Pool,
  { log = console as Log, timer = realTimer, compact }: { log?: Log; timer?: Timer; compact?: () => Promise<void> } = {},
): StorageJobs {
  let latest: StorageSummary | null = null;
  let written = 0;
  let soon = false;
  let stopped = false;
  const cancels = new Set<() => void>();

  const measure = async (): Promise<StorageSummary | null> => {
    try {
      latest = summarize(await measureBuckets(storage));
      log.info(
        `powersync storage: ${latest.operations} operations for ${latest.liveRows} live rows in ${latest.buckets} buckets (${latest.opsPerRow ?? "-"} per row), ${latest.stuck} stuck, ${latest.fragmentedBuckets} fragmented`,
      );
      return latest;
    } catch (error) {
      log.error("powersync storage: measuring failed", error);
      return null;
    }
  };
  const defragmentNow = async (): Promise<DefragmentResult | null> => {
    try {
      const done = await defragment(app, storage);
      if (done === null) log.info("powersync storage: another server is defragmenting");
      else if (done.buckets.length > 0) log.info(`powersync storage: rewrote ${done.rows} rows in ${done.buckets.length} fragmented buckets for tonight's compaction`);
      if (done !== null && done.unknownTables.length > 0) log.error("powersync storage: buckets name tables defragmentation doesn't know", done.unknownTables);
      return done;
    } catch (error) {
      log.error("powersync storage: defragmenting failed", error);
      return null;
    }
  };
  const daily = (hour: number, minute: number, run: () => Promise<unknown>) => {
    const next = () => {
      if (stopped) return;
      const cancel = timer(msUntilUtc(hour, minute), () => {
        cancels.delete(cancel);
        void run().finally(next);
      });
      cancels.add(cancel);
    };
    next();
  };

  /** After bulk writes: defragment, then ask for a compaction, whether or not this server did the rewriting. */
  const afterBulk = async (): Promise<void> => {
    await defragmentNow();
    if (compact === undefined) return;
    try {
      await compact();
      log.info("powersync storage: asked for a compaction after bulk writes");
    } catch (error) {
      log.error("powersync storage: asking for a compaction failed", error);
    }
  };
  const rowsWritten = (rows: number): void => {
    if (stopped || !(rows > 0)) return;
    written += rows;
    if (written < BULK_ROWS || soon) return;
    soon = true;
    const cancel = timer(BULK_DELAY_MS, () => {
      cancels.delete(cancel);
      soon = false;
      written = 0;
      void afterBulk();
    });
    cancels.add(cancel);
  };

  const first = (tries: number): void => {
    void measure().then((measured) => {
      if (measured !== null || stopped || tries >= STARTUP_TRIES) return;
      const cancel = timer(STARTUP_RETRY_MS, () => {
        cancels.delete(cancel);
        first(tries + 1);
      });
      cancels.add(cancel);
    });
  };
  first(1);
  daily(2, 30, defragmentNow);
  daily(4, 0, measure);
  return {
    latest: () => latest,
    measure,
    defragment: defragmentNow,
    rowsWritten,
    afterBulk,
    stop: () => {
      stopped = true;
      for (const cancel of cancels) cancel();
      cancels.clear();
    },
  };
}
