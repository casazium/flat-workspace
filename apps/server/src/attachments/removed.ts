import { decodeDoc, encodeDoc } from "@workspace/editor";
import type pg from "pg";

/**
 * Cleaning up removed files (docs/design/removed-files.md; decision 0151). A file's row is deleted once the daily check
 * has found it named by no page for REMOVED_KEEP_DAYS, and no version in page history shows it. The file store's sweep
 * then removes its bytes, a week later.
 *
 * A deletion can't be undone from the app, so every doubt keeps the file:
 * - Names are looked for in a page's stored bytes, where an id is plain text, not by reading the page as our document:
 *   a page this code can't read still counts as a use.
 * - Every page is read again each time. Nothing is remembered of what a page named, so nothing remembered can be wrong.
 * - Days are counted, not worked out from a date, and a gap starts the counts again.
 * - Whatever changed since the reading is looked at once more, under the uploads' lock, before anything is deleted.
 */

/** How many days a file no page shows is kept, however short the workspace's history. */
export const REMOVED_KEEP_DAYS = 30;
/** The daily checks in a row that takes: the first and the last of 31, a day apart each, are 30 whole days apart. */
export const CHECKS_TO_DELETE = REMOVED_KEEP_DAYS + 1;
const HOUR_MS = 60 * 60 * 1000;
/** A workspace's files are counted once a day at most. */
export const COUNT_EVERY_MS = 24 * HOUR_MS;
/** With no count for this long, a file may have been back in use unseen: the counts start again. */
export const RESTART_AFTER_MS = 48 * HOUR_MS;

/** Files deleted under one hold of the uploads' lock: looking for more in what was saved meanwhile would keep uploads waiting. */
export const DELETE_AT_ONCE = 200;

/** Which of `ids` are in some bytes. One pass over the bytes, however many ids there are. */
export function idFinder(ids: Iterable<string>): (bytes: Uint8Array, into: Set<string>) => void {
  const known = new Set(ids);
  // The byte after an id can look like part of it, so each length our ids have is tried rather than a pattern.
  const lengths = [...new Set([...known].map((id) => id.length))];
  return (bytes, into) => {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = buffer.indexOf("a_"); at !== -1; at = buffer.indexOf("a_", at + 1)) {
      for (const length of lengths) {
        const id = buffer.toString("latin1", at, at + length);
        if (known.has(id)) into.add(id);
      }
    }
  };
}

/** SQL: a page's stored copy and what is waiting to be merged into it, in one statement: the page service merges updates
 * into the copy and deletes them in one transaction, and between two statements that would show neither. */
const PAGE = `SELECT b.snapshot, b.compacted_at::text, b.unkept_authors IS NOT NULL AS unkept,
         ARRAY(SELECT u.update FROM page_bodies.page_update u WHERE u.page_id = b.page_id ORDER BY u.seq) AS updates,
         ARRAY(SELECT u.seq::text FROM page_bodies.page_update u WHERE u.page_id = b.page_id ORDER BY u.seq) AS seqs
    FROM page_bodies.page_body b WHERE b.page_id = $1`;
type PageRow = { snapshot: Buffer; compacted_at: string; unkept: boolean; updates: Buffer[]; seqs: string[] };
const PAGES = "SELECT b.page_id AS id FROM page_bodies.page_body b JOIN app.page p ON p.id = b.page_id WHERE p.workspace_id = $1 ORDER BY b.page_id";

/** A page as stored: its copy, the updates not yet merged into it, and whether history is still owed that copy. */
export type StoredPage = { snapshot: Uint8Array; updates: readonly Uint8Array[]; unkept: boolean };

/**
 * The files a stored page names. Updates not yet merged still hold the id of a file they removed, and a page nobody
 * opens again may never merge them, so those are applied first; if that fails, the bytes as they are decide. A copy
 * history hasn't taken yet may become a version at the next edit, so what it names counts too.
 */
export function filesNamed({ snapshot, updates, unkept }: StoredPage, find: ReturnType<typeof idFinder>): Set<string> {
  const raw = new Set<string>();
  find(snapshot, raw);
  if (updates.length === 0) return raw;
  const kept = new Set(unkept ? raw : []);
  for (const update of updates) find(update, raw);
  if (raw.size === 0) return raw;
  try {
    const doc = decodeDoc(snapshot, ...updates);
    try {
      find(encodeDoc(doc), kept);
    } finally {
      doc.destroy();
    }
    return kept;
  } catch {
    return raw;
  }
}

export type CleanOptions = {
  readonly pool: pg.Pool;
  readonly now?: () => Date;
  /** Told of a workspace whose check failed, by id and the error's name: never what a page holds. */
  readonly log?: (message: string) => void;
  /** Whether the server is closing: the check stops between two reads, having deleted nothing it hadn't finished with. */
  readonly stopped?: () => boolean;
  /** Tests act between the steps here. */
  readonly between?: (step: "read" | "counted" | "versions") => Promise<void>;
};
export type Cleaned = { workspaces: number; deleted: number; bytes: number; failed: number };

class Stopped extends Error {
  override name = "Stopped";
}

/** What was read of a workspace, to tell afterwards what is new or differs. Never judged by time: a save's is when it began. */
type Seen = { pages: Map<string, string>; updates: string[]; versions: Map<string, string> };

/** Checks every workspace not counted for a day. One server at a time; another finds the lock taken and does nothing. */
export async function cleanRemovedFiles(options: CleanOptions): Promise<Cleaned> {
  const { pool, now = () => new Date(), log = () => {}, stopped = () => false } = options;
  const total: Cleaned = { workspaces: 0, deleted: 0, bytes: 0, failed: 0 };
  const holder = await pool.connect();
  try {
    const { rows } = await holder.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtext('app.removed_files')) AS held");
    if (!rows[0]!.held) return total;
    try {
      const due = await pool.query<{ id: string }>(
        // A deleted workspace is left as it was: it may be restored, and its files go with it if it isn't.
        `SELECT w.id FROM app.workspace w LEFT JOIN app.file_check c ON c.workspace_id = w.id
          WHERE w.deleted_at IS NULL AND (c.checked_at IS NULL OR c.checked_at <= $1) AND EXISTS (SELECT 1 FROM app.attachment a WHERE a.workspace_id = w.id)
          ORDER BY c.checked_at NULLS FIRST, w.id`,
        [new Date(now().getTime() - COUNT_EVERY_MS)],
      );
      for (const { id } of due.rows) {
        if (stopped()) break;
        try {
          const done = await cleanWorkspace(options, id);
          total.workspaces++;
          total.deleted += done.deleted;
          total.bytes += done.bytes;
        } catch (error) {
          if (error instanceof Stopped) break;
          total.failed++;
          log(`checking for removed files failed in workspace ${id}, so none were deleted there: ${error instanceof Error ? error.name : "unknown error"}`);
        }
      }
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext('app.removed_files'))");
    }
  } finally {
    holder.release();
  }
  return total;
}

async function cleanWorkspace({ pool, now = () => new Date(), stopped = () => false, between = async () => {} }: CleanOptions, workspaceId: string): Promise<{ deleted: number; bytes: number }> {
  const goOn = () => {
    if (stopped()) throw new Stopped();
  };
  // Only the files here before the reading are counted: one uploaded during it may be on a page already read.
  const files = (await pool.query<{ id: string }>("SELECT id FROM app.attachment WHERE workspace_id = $1", [workspaceId])).rows.map((r) => r.id);
  const find = idFinder(files);
  const seen: Seen = { pages: new Map(), updates: [], versions: new Map() };
  const named = new Set<string>();

  // 1. Every page, Private ones and the trash included.
  const pages = await pool.query<{ id: string }>(PAGES, [workspaceId]);
  for (const { id } of pages.rows) {
    goOn();
    const { rows } = await pool.query<PageRow>(PAGE, [id]);
    const page = rows[0];
    if (page === undefined) continue; // Deleted since it was listed.
    seen.pages.set(id, page.compacted_at);
    for (const seq of page.seqs) seen.updates.push(seq);
    for (const file of filesNamed(page, find)) named.add(file);
  }
  await between("read");
  goOn();

  // 2. The count, with when it was made.
  const restarted = await countDay(pool, workspaceId, files, [...named], now());
  await between("counted");
  // Nothing goes on the day the counts start again, whatever a row skipped by it still says.
  if (restarted) return { deleted: 0, bytes: 0 };

  // 3. Files due, but for those a version already known still shows.
  const { rows: due } = await pool.query<{ id: string }>(
    `SELECT a.id FROM app.attachment a
      WHERE a.workspace_id = $1 AND a.unused_days >= $2 AND NOT a.id = ANY($3)
        AND NOT EXISTS (SELECT 1 FROM page_bodies.page_history h WHERE h.id = a.kept_by_version AND h.taken_at = a.kept_by_taken)
      ORDER BY a.id`,
    [workspaceId, CHECKS_TO_DELETE, [...named]],
  );
  const left = new Set(due.map((r) => r.id));
  if (left.size === 0) return { deleted: 0, bytes: 0 };
  const versions = await pool.query<{ id: string; taken_at: string }>(
    "SELECT h.id, h.taken_at::text FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id WHERE p.workspace_id = $1 ORDER BY h.taken_at DESC, h.id",
    [workspaceId],
  );
  for (const v of versions.rows) {
    if (left.size === 0) break;
    goOn();
    const { rows } = await pool.query<{ snapshot: Buffer; taken_at: string }>("SELECT snapshot, taken_at::text FROM page_bodies.page_history WHERE id = $1", [v.id]);
    if (rows[0] === undefined) continue; // Expired since it was listed.
    seen.versions.set(v.id, rows[0].taken_at);
    const shown = new Set<string>();
    idFinder(left)(rows[0].snapshot, shown);
    if (shown.size === 0) continue;
    await pool.query("UPDATE app.attachment SET kept_by_version = $2, kept_by_taken = $3::timestamptz WHERE id = ANY($1)", [[...shown], v.id, rows[0].taken_at]);
    for (const id of shown) left.delete(id);
  }
  await between("versions");
  if (left.size === 0) return { deleted: 0, bytes: 0 };
  const total = { deleted: 0, bytes: 0 };
  const gone = [...left];
  for (let i = 0; i < gone.length; i += DELETE_AT_ONCE) {
    goOn();
    const done = await deleteUnlessChanged(pool, workspaceId, gone.slice(i, i + DELETE_AT_ONCE), seen);
    total.deleted += done.deleted;
    total.bytes += done.bytes;
  }
  return total;
}

/** Adds a day to each file no page named and starts the rest from 0, in one transaction with when it was done. Says whether every count started again. */
async function countDay(pool: pg.Pool, workspaceId: string, files: readonly string[], named: readonly string[], now: Date): Promise<boolean> {
  return inTransaction(pool, async (db) => {
    const last = await db.query<{ checked_at: Date }>("SELECT checked_at FROM app.file_check WHERE workspace_id = $1", [workspaceId]);
    const before = last.rows[0]?.checked_at;
    const restart = before === undefined || now.getTime() - before.getTime() > RESTART_AFTER_MS;
    // Only rows that change, in one order, and none something else holds (a page being deleted with its files): those
    // wait a day.
    await db.query(
      `WITH mine AS (
         SELECT id, CASE WHEN $4 OR id = ANY($3) THEN 0 ELSE LEAST(unused_days + 1, $5) END AS days
           FROM app.attachment WHERE workspace_id = $1 AND id = ANY($2)
            AND unused_days <> CASE WHEN $4 OR id = ANY($3) THEN 0 ELSE LEAST(unused_days + 1, $5) END
          ORDER BY id FOR UPDATE SKIP LOCKED
       )
       UPDATE app.attachment a SET unused_days = mine.days FROM mine WHERE a.id = mine.id`,
      [workspaceId, files, named, restart, CHECKS_TO_DELETE],
    );
    await db.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET checked_at = EXCLUDED.checked_at", [workspaceId, now]);
    return restart;
  });
}

/**
 * 4. Under the lock uploads and imports take: looks for the files in every copy, update and version that is new or
 * differs from what was read, in one statement, then deletes the rest at once. All the slow reading was done before.
 */
async function deleteUnlessChanged(pool: pg.Pool, workspaceId: string, due: readonly string[], seen: Seen): Promise<{ deleted: number; bytes: number }> {
  return inTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [workspaceId]);
    const { rows: back } = await db.query<{ id: string }>(
      `WITH due AS (SELECT id, convert_to(id, 'UTF8') AS bytes FROM unnest($2::text[]) AS d(id)),
            changed AS MATERIALIZED (
              SELECT b.snapshot AS bytes FROM page_bodies.page_body b JOIN app.page p ON p.id = b.page_id
               WHERE p.workspace_id = $1 AND NOT EXISTS (SELECT 1 FROM unnest($3::text[], $4::text[]) AS s(id, at) WHERE s.id = b.page_id AND s.at = b.compacted_at::text)
              UNION ALL
              SELECT u.update FROM page_bodies.page_update u JOIN app.page p ON p.id = u.page_id
               WHERE p.workspace_id = $1 AND NOT EXISTS (SELECT 1 FROM unnest($5::bigint[]) AS s(seq) WHERE s.seq = u.seq)
              UNION ALL
              SELECT h.snapshot FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id
               WHERE p.workspace_id = $1 AND NOT EXISTS (SELECT 1 FROM unnest($6::text[], $7::text[]) AS s(id, at) WHERE s.id = h.id AND s.at = h.taken_at::text)
            )
       SELECT id FROM due WHERE EXISTS (SELECT 1 FROM changed WHERE position(due.bytes IN changed.bytes) > 0)`,
      [workspaceId, due, [...seen.pages.keys()], [...seen.pages.values()], seen.updates, [...seen.versions.keys()], [...seen.versions.values()]],
    );
    const found = new Set(back.map((r) => r.id));
    const gone = await db.query<{ size: string }>(
      `DELETE FROM app.attachment WHERE id IN (SELECT id FROM app.attachment WHERE id = ANY($1) AND unused_days >= $2 ORDER BY id FOR UPDATE SKIP LOCKED) RETURNING size`,
      [due.filter((id) => !found.has(id)), CHECKS_TO_DELETE],
    );
    return { deleted: gone.rows.length, bytes: gone.rows.reduce((n, r) => n + Number(r.size), 0) };
  });
}

/** The files waiting in each workspace, for `admin unused-files`: totals, so nobody's Private page is given away. */
export type Waiting = { workspaceId: string; files: number; bytes: number; checkedAt: Date; keptByHistory: number; mostDays: number };
export async function filesWaiting(pool: pg.Pool): Promise<Waiting[]> {
  const { rows } = await pool.query<{ id: string; files: number; bytes: string; checked_at: Date; kept: number; most: number | null }>(
    `SELECT a.workspace_id AS id, count(*)::int AS files, app.workspace_removed_bytes(a.workspace_id)::text AS bytes, c.checked_at,
            count(v.id)::int AS kept, max(a.unused_days) FILTER (WHERE v.id IS NULL)::int AS most
       FROM app.attachment a JOIN app.file_check c USING (workspace_id) JOIN app.workspace w ON w.id = a.workspace_id
       LEFT JOIN page_bodies.page_history v ON v.id = a.kept_by_version AND v.taken_at = a.kept_by_taken
      WHERE a.unused_days > 0 AND w.deleted_at IS NULL GROUP BY a.workspace_id, c.checked_at ORDER BY a.workspace_id`,
  );
  return rows.map((r) => ({ workspaceId: r.id, files: r.files, bytes: Number(r.bytes), checkedAt: r.checked_at, keptByHistory: r.kept, mostDays: r.most ?? 0 }));
}

/** The first day a file found unused on `days` checks can go, if every check until then finds it so. */
export const canGoFrom = (days: number, checkedAt: Date): Date => new Date(checkedAt.getTime() + Math.max(1, CHECKS_TO_DELETE - days) * COUNT_EVERY_MS);

/** One workspace's waiting files, those nearest to going first. */
export type WaitingFile = { id: string; size: number; days: number; keptByHistory: boolean; checkedAt: Date };
export async function filesWaitingIn(pool: pg.Pool, workspaceId: string): Promise<WaitingFile[]> {
  const { rows } = await pool.query<{ id: string; size: string; days: number; kept: boolean; checked_at: Date }>(
    `SELECT a.id, a.size::text, a.unused_days AS days, v.id IS NOT NULL AS kept, c.checked_at
       FROM app.attachment a JOIN app.file_check c USING (workspace_id) LEFT JOIN page_bodies.page_history v ON v.id = a.kept_by_version AND v.taken_at = a.kept_by_taken
      WHERE a.workspace_id = $1 AND a.unused_days > 0 ORDER BY a.unused_days DESC, a.id`,
    [workspaceId],
  );
  return rows.map((r) => ({ id: r.id, size: Number(r.size), days: r.days, keptByHistory: r.kept, checkedAt: r.checked_at }));
}

/** Starts every count again, after a backup is restored: devices then have the whole time to send what they hold. */
export async function resetCounts(pool: pg.Pool): Promise<number> {
  return inTransaction(pool, async (db) => {
    const { rowCount } = await db.query("UPDATE app.attachment SET unused_days = 0 WHERE unused_days > 0");
    await db.query("DELETE FROM app.file_check");
    return rowCount ?? 0;
  });
}

/** One file, and the pages and versions that show it, for `admin delete-file`; null when the workspace has no such file. */
export type FileUses = { size: number; pages: string[]; versions: number; sameBytes: number };
export async function usesOf(pool: pg.Pool, workspaceId: string, id: string): Promise<FileUses | null> {
  const file = await pool.query<{ size: string; same: number }>(
    `SELECT a.size::text, (SELECT count(*)::int FROM app.attachment b WHERE b.workspace_id = a.workspace_id AND b.content_hash = a.content_hash AND b.id <> a.id) AS same
       FROM app.attachment a WHERE a.workspace_id = $1 AND a.id = $2`,
    [workspaceId, id],
  );
  if (file.rows[0] === undefined) return null;
  const find = idFinder([id]);
  const pages: string[] = [];
  for (const page of (await pool.query<{ id: string }>(PAGES, [workspaceId])).rows) {
    const { rows } = await pool.query<PageRow>(PAGE, [page.id]);
    if (rows[0] !== undefined && filesNamed({ ...rows[0], unkept: false }, find).size > 0) pages.push(page.id);
  }
  const versions = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id WHERE p.workspace_id = $1 AND position(convert_to($2, 'UTF8') IN h.snapshot) > 0",
    [workspaceId, id],
  );
  return { size: Number(file.rows[0].size), pages, versions: versions.rows[0]!.n, sameBytes: file.rows[0].same };
}

/** Deletes one file now, whatever shows it. Its bytes go with the file store's sweep, as any file's. False when it is gone already. */
export async function deleteFile(pool: pg.Pool, workspaceId: string, id: string): Promise<boolean> {
  return inTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [workspaceId]);
    return (await db.query("DELETE FROM app.attachment WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rowCount === 1;
  });
}

async function inTransaction<T>(pool: pg.Pool, work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** How often the server looks for workspaces due a count; the first look is this long after it starts. */
export const LOOK_EVERY_MS = HOUR_MS;

/** Runs the check hourly, never twice at once. `stop` waits for the read or deletion under way. */
export function startRemovedFiles(options: Omit<CleanOptions, "stopped"> & { log: (message: string) => void }, everyMs = LOOK_EVERY_MS): { stop: () => Promise<void> } {
  let stopping = false;
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    running ??= cleanRemovedFiles({ ...options, stopped: () => stopping })
      .then(
        (n) => {
          if (n.deleted > 0) options.log(`deleted ${n.deleted} removed files, ${n.bytes} bytes, that no page has shown for ${REMOVED_KEEP_DAYS} days and no version shows`);
        },
        (error: unknown) => options.log(`checking for removed files failed: ${error instanceof Error ? error.message : String(error)}`),
      )
      .finally(() => {
        running = null;
      });
  }, everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      await running;
    },
  };
}
