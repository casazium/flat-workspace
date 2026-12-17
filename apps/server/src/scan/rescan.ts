import type pg from "pg";
import type { FileStore } from "../attachments/files.ts";
import { msUntilUtc, realTimer, type Timer } from "../compaction.ts";
import { ScanError, type Scanner, type Verdict } from "./clamd.ts";
import { recordVerdict } from "./scanning.ts";

/**
 * The nightly rescan (M7 PR 6c; docs/design/m7-6c-scanning.md): files stored before scanning began, and files checked
 * longest ago, against today's signatures. Files never scanned go first, then the oldest verdicts, infected ones
 * included, so a false positive clears once its signature is withdrawn. One file at a time, so uploads keep clamd's
 * other threads; at most `budgetMs` a night; one server at a time, by an advisory lock.
 */

/** A file is due again when its verdict is older than this. */
export const RESCAN_DAYS = 7;
/** At most this long a night. */
export const RESCAN_BUDGET_MS = 60 * 60 * 1000;
/** Files read from the database at once. */
export const RESCAN_BATCH = 200;
/** 01:15 UTC: before defragmentation (02:30) and compaction (03:00), when fewest people upload. */
export const RESCAN_AT = { hour: 1, minute: 15 };
const LOCK = "hashtext('flat-workspace.rescan')";

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: string, e?: unknown) => void };

export type RescanResult = {
  scanned: number;
  infected: number;
  cleared: number;
  /** Files due that this run didn't reach: over its budget, or the scanner stopped answering. */
  left: number;
  /** Files a page names that aren't on disk. */
  missing: number;
  /** Files clamd couldn't check while it was answering otherwise: tried again tomorrow, after the rest. */
  failed: number;
};

type Due = { workspace_id: string; content_hash: string; verdict: Verdict["kind"] | null };

/** Rescans what is due, as one server; null if another holds the lock. */
export async function rescan(
  pool: pg.Pool,
  files: FileStore,
  scanner: Scanner,
  {
    log,
    now = Date.now,
    budgetMs = RESCAN_BUDGET_MS,
    batch = RESCAN_BATCH,
    days = RESCAN_DAYS,
    stopping = () => false,
  }: { log: Log; now?: () => number; budgetMs?: number; batch?: number; days?: number; stopping?: () => boolean },
): Promise<RescanResult | null> {
  const held = await pool.connect();
  try {
    const locked = await held.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(${LOCK}) AS ok`);
    if (!locked.rows[0]!.ok) return null;
    try {
      return await run(pool, files, scanner, { log, now, budgetMs, batch, days, stopping });
    } finally {
      await held.query(`SELECT pg_advisory_unlock(${LOCK})`);
    }
  } finally {
    held.release();
  }
}

async function run(
  pool: pg.Pool,
  files: FileStore,
  scanner: Scanner,
  { log, now, budgetMs, batch, days, stopping }: { log: Log; now: () => number; budgetMs: number; batch: number; days: number; stopping: () => boolean },
): Promise<RescanResult> {
  const started = now();
  const result: RescanResult = { scanned: 0, infected: 0, cleared: 0, left: 0, missing: 0, failed: 0 };
  const before = new Date(started - days * 86_400_000);
  // Each file at most once a run, so one that can't be read isn't picked again and again.
  const seen = new Set<string>();
  let engine: string | null = null;
  try {
    engine = await scanner.version();
  } catch {
    // The scans themselves say whether clamd answers.
  }
  let stopped = false;
  for (;;) {
    if (now() - started >= budgetMs || stopping()) break;
    const due = await dueFiles(pool, before, batch, [...seen]);
    if (due.length === 0) break;
    for (const file of due) {
      if (now() - started >= budgetMs || stopping()) {
        stopped = true;
        break;
      }
      const key = `${file.workspace_id}/${file.content_hash}`;
      seen.add(key);
      const stream = await files.open(file.workspace_id, file.content_hash);
      if (stream === null) {
        result.missing++;
        continue;
      }
      const at = new Date(now());
      let verdict: Verdict;
      try {
        verdict = await scanner.scan(stream);
      } catch (error) {
        stream.destroy();
        if (!(error instanceof ScanError)) throw error;
        // clamd still answering means this one file is the trouble (an archive too slow to check, say): it is
        // counted and the run goes on, so one file can't hold up every other night after night.
        if (await scanner.ping()) {
          result.failed++;
          log.warn(`malware rescan: a file couldn't be checked (${error.message}); tried again tomorrow (workspace ${file.workspace_id}, file ${file.content_hash})`);
          continue;
        }
        // Not checked: still due, and counted so.
        seen.delete(key);
        log.error("malware rescan: the scanner stopped answering; the rest waits for tomorrow", error);
        stopped = true;
        break;
      }
      if (!(await record(pool, file, verdict, engine, at))) continue;
      result.scanned++;
      if (verdict.kind === "infected") {
        result.infected++;
        if (file.verdict !== "infected") log.warn(`malware rescan: a stored file holds malware (${verdict.signature}); it can no longer be downloaded (workspace ${file.workspace_id}, file ${file.content_hash})`);
      } else if (file.verdict === "infected") {
        result.cleared++;
        log.info(`malware rescan: a file once found infected is now clean; it can be downloaded again (workspace ${file.workspace_id}, file ${file.content_hash})`);
      }
    }
    if (stopped) break;
  }
  result.left = await countDue(pool, before, [...seen]);
  log.info(
    `malware rescan: scanned ${result.scanned} files, ${result.infected} infected, ${result.cleared} cleared, ${result.missing} missing, ${result.failed} couldn't be checked; ${result.left} still due`,
  );
  return result;
}

/** Files pages name, in workspaces not deleted, never scanned or scanned before `before`: never-scanned first. */
const DUE = `
  FROM (SELECT DISTINCT workspace_id, content_hash FROM app.attachment) a
  JOIN app.workspace w ON w.id = a.workspace_id AND w.deleted_at IS NULL
  LEFT JOIN app.file_scan s ON s.workspace_id = a.workspace_id AND s.content_hash = a.content_hash
  WHERE (s.scanned_at IS NULL OR s.scanned_at < $1) AND NOT ((a.workspace_id || '/' || a.content_hash) = ANY ($2::text[]))`;

async function dueFiles(pool: pg.Pool, before: Date, limit: number, seen: string[]): Promise<Due[]> {
  const { rows } = await pool.query<Due>(
    `SELECT a.workspace_id, a.content_hash, s.verdict ${DUE} ORDER BY s.scanned_at NULLS FIRST, a.workspace_id, a.content_hash LIMIT $3`,
    [before, seen, limit],
  );
  return rows;
}

async function countDue(pool: pg.Pool, before: Date, seen: string[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n ${DUE}`, [before, seen]);
  return rows[0]!.n;
}

/** Records a verdict under the workspace's attachments lock, only while a page still names the file; says whether it did. */
async function record(pool: pg.Pool, file: Due, verdict: Verdict, engine: string | null, at: Date): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [file.workspace_id]);
    const named = await client.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 LIMIT 1", [file.workspace_id, file.content_hash]);
    if ((named.rowCount ?? 0) === 0) {
      await client.query("COMMIT");
      return false;
    }
    await recordVerdict(client, file.workspace_id, file.content_hash, verdict, engine, at);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Marks every file due, as after a database is restored from a backup (`admin rescan`). Returns how many verdicts. */
export async function markAllDue(pool: pg.Pool): Promise<number> {
  const { rowCount } = await pool.query("UPDATE app.file_scan SET scanned_at = 'epoch'");
  return rowCount ?? 0;
}

/**
 * Rescans daily at RESCAN_AT; a failed run is logged and the schedule goes on. Returns a stop function that cancels the
 * next run and waits for one running to stop after its current file.
 */
export function startRescan(
  pool: pg.Pool,
  files: FileStore,
  scanner: Scanner,
  { log, timer = realTimer, at = RESCAN_AT }: { log: Log; timer?: Timer; at?: { hour: number; minute: number } },
): () => Promise<void> {
  let stopped = false;
  let cancel = () => {};
  let running: Promise<void> = Promise.resolve();
  const next = () => {
    if (stopped) return;
    cancel = timer(msUntilUtc(at.hour, at.minute), () => {
      if (stopped) return;
      running = rescan(pool, files, scanner, { log, stopping: () => stopped })
        .then((done) => {
          if (done === null) log.info("malware rescan: another server is rescanning");
        })
        .catch((error: unknown) => log.error("malware rescan: failed", error))
        .finally(next);
    });
  };
  next();
  return async () => {
    stopped = true;
    cancel();
    await running;
  };
}
