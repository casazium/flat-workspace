import { decodeDoc, encodeDoc } from "@workspace/editor";
import type pg from "pg";
import { lockWorkspaces } from "../upload/store.ts";
import { readInto, startReading, writeShown } from "./shown.ts";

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
/**
 * How many days a file is kept whose page was deleted for good and that nothing else has shown since (decision 0159):
 * time for a copy cut and not pasted yet, or pasted on a device that is offline, to turn up.
 */
export const ALONE_KEEP_DAYS = 7;
const CHECKS_ALONE = ALONE_KEEP_DAYS + 1;
/** SQL: how many checks in a row a file `a` has to be found unused on. */
const ENOUGH = `(CASE WHEN a.after_page = 'alone' THEN ${CHECKS_ALONE} ELSE ${CHECKS_TO_DELETE} END)`;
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
export const PAGE = `SELECT b.snapshot, b.compacted_at::text, b.unkept_authors IS NOT NULL AS unkept,
         ARRAY(SELECT u.update FROM page_bodies.page_update u WHERE u.page_id = b.page_id ORDER BY u.seq) AS updates,
         ARRAY(SELECT u.seq::text FROM page_bodies.page_update u WHERE u.page_id = b.page_id ORDER BY u.seq) AS seqs
    FROM page_bodies.page_body b WHERE b.page_id = $1`;
export type PageRow = { snapshot: Buffer; compacted_at: string; unkept: boolean; updates: Buffer[]; seqs: string[] };
export const PAGES = "SELECT b.page_id AS id FROM page_bodies.page_body b JOIN app.page p ON p.id = b.page_id WHERE p.workspace_id = $1 ORDER BY b.page_id";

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
  /** Told of a workspace's deletions, and of a check that failed, by id and the error's name: never what a page holds. */
  readonly log?: (message: string) => void;
  /** Whether the server is closing: the check stops between two reads, having deleted nothing it hadn't finished with. */
  readonly stopped?: () => boolean;
  /** Tests act between the steps here. */
  readonly between?: (step: "read" | "counted" | "versions") => Promise<void>;
};
export type Cleaned = { workspaces: number; deleted: number; bytes: number; failed: number; /** Workspaces whose counts started again after a gap. */ restarted: number };

/** An error by its name and Postgres's code for it, never its message, which may quote a row. */
const nameOf = (error: unknown): string => {
  if (!(error instanceof Error)) return "unknown error";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? `${error.name} ${code}` : error.name;
};

/** Something else holds a row whose count must go back to 0. */
class RowsHeld extends Error {
  override name = "RowsHeld";
}
class Stopped extends Error {
  override name = "Stopped";
}

/** What was read of a workspace, to tell afterwards what is new or differs. Never judged by time: a save's is when it began. */
type Seen = { pages: Map<string, string>; updates: string[]; versions: Map<string, string> };

/** Checks every workspace not counted for a day. One server at a time; another finds the lock taken and does nothing. */
export async function cleanRemovedFiles(options: CleanOptions): Promise<Cleaned> {
  const { pool, now = () => new Date(), log = () => {}, stopped = () => false } = options;
  const total: Cleaned = { workspaces: 0, deleted: 0, bytes: 0, failed: 0, restarted: 0 };
  const holder = await pool.connect();
  // The lock goes with its connection, and another server may then take it: nothing more is done here.
  let lost = false;
  holder.on("error", () => (lost = true));
  const mine: CleanOptions = { ...options, stopped: () => lost || stopped() };
  try {
    const { rows } = await holder.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtext('app.removed_files')) AS held");
    if (!rows[0]!.held) return total;
    try {
      const due = await pool.query<{ id: string }>(
        // A deleted workspace is left as it was: it may be restored, and its files go with it if it isn't. One checked
        // in the future was checked while the clock was wrong, and is due now.
        `SELECT w.id FROM app.workspace w LEFT JOIN app.file_check c ON c.workspace_id = w.id
          WHERE w.deleted_at IS NULL AND (c.checked_at IS NULL OR c.checked_at <= $1 OR c.checked_at > $2) AND EXISTS (SELECT 1 FROM app.attachment a WHERE a.workspace_id = w.id)
          ORDER BY c.checked_at NULLS FIRST, w.id`,
        [new Date(now().getTime() - COUNT_EVERY_MS), now()],
      );
      for (const { id } of due.rows) {
        if (mine.stopped!()) break;
        // Added to as each batch is committed, so whatever stops the rest, what went is known.
        const gone = { deleted: 0, bytes: 0 };
        let stop = false;
        try {
          if (await cleanWorkspace(mine, id, gone)) total.restarted++;
          total.workspaces++;
        } catch (error) {
          if (error instanceof Stopped) stop = true;
          else {
            total.failed++;
            log(`checking for removed files failed in workspace ${id}, after deleting ${gone.deleted}: ${nameOf(error)}`);
          }
        }
        total.deleted += gone.deleted;
        total.bytes += gone.bytes;
        if (gone.deleted > 0) log(`deleted ${gone.deleted} removed files, ${gone.bytes} bytes, in workspace ${id}: no page has shown them for ${REMOVED_KEEP_DAYS} days, or for ${ALONE_KEEP_DAYS} once their page was deleted, and no version shows them`);
        if (stop) break;
      }
    } finally {
      if (!lost) await holder.query("SELECT pg_advisory_unlock(hashtext('app.removed_files'))").catch(() => (lost = true));
      if (lost) log("checking for removed files stopped: its database connection was lost");
    }
  } finally {
    // One that may still hold the lock isn't given back to the pool.
    holder.release(lost);
  }
  return total;
}

/** Checks one workspace to its end, and records that it got there. Says whether its counts started again after a gap. */
async function cleanWorkspace(options: CleanOptions, workspaceId: string, gone: { deleted: number; bytes: number }): Promise<boolean> {
  const restarted = await checkWorkspace(options, workspaceId, gone);
  await options.pool.query("UPDATE app.file_check SET completed_at = checked_at WHERE workspace_id = $1", [workspaceId]);
  return restarted;
}

async function checkWorkspace({ pool, now = () => new Date(), stopped = () => false, between = async () => {} }: CleanOptions, workspaceId: string, gone: { deleted: number; bytes: number }): Promise<boolean> {
  const goOn = () => {
    if (stopped()) throw new Stopped();
  };
  // Only the files here before the reading are counted: one uploaded during it may be on a page already read.
  const reading = await startReading(pool, workspaceId);
  const { files, named } = reading;
  const find = idFinder(files);
  const seen: Seen = { pages: new Map(), updates: [], versions: new Map() };

  // 1. Every page, Private ones and the trash included.
  const pages = await pool.query<{ id: string }>(PAGES, [workspaceId]);
  for (const { id } of pages.rows) {
    goOn();
    const { rows } = await pool.query<PageRow>(PAGE, [id]);
    const page = rows[0];
    if (page === undefined) continue; // Deleted since it was listed.
    seen.pages.set(id, page.compacted_at);
    for (const seq of page.seqs) seen.updates.push(seq);
    readInto(reading, id, page, find);
  }
  await between("read");
  goOn();

  // Where each file is, for the readers of a file whose own page is in the trash or gone.
  await writeShown(pool, workspaceId, reading);

  // 2. The count, with when it was made.
  const counts = await countDay(pool, workspaceId, files, [...named], now());
  await between("counted");
  // Nothing goes on the day the counts start again, whatever a row skipped by it still says.
  if (counts !== "on") return counts === "again";

  // 3. Files due, but for those a version already known still shows.
  const { rows: due } = await pool.query<{ id: string }>(
    `SELECT a.id FROM app.attachment a
      WHERE a.workspace_id = $1 AND a.unused_days >= ${ENOUGH} AND NOT a.id = ANY($2)
        AND NOT EXISTS (SELECT 1 FROM page_bodies.page_history h WHERE h.id = a.kept_by_version AND h.taken_at = a.kept_by_taken)
      ORDER BY a.id`,
    [workspaceId, [...named]],
  );
  const left = new Set(due.map((r) => r.id));
  if (left.size === 0) return false;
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
    await pool.query("UPDATE app.attachment SET kept_by_version = $2, kept_by_taken = $3::timestamptz, after_page = CASE WHEN after_page = 'alone' THEN 'shown' ELSE after_page END WHERE id IN (SELECT id FROM app.attachment WHERE id = ANY($1) ORDER BY id FOR UPDATE SKIP LOCKED)", [[...shown], v.id, rows[0].taken_at]);
    for (const id of shown) left.delete(id);
  }
  await between("versions");
  const going = [...left];
  for (let i = 0; i < going.length; i += DELETE_AT_ONCE) {
    goOn();
    const done = await deleteUnlessChanged(pool, workspaceId, going.slice(i, i + DELETE_AT_ONCE), seen);
    gone.deleted += done.deleted;
    gone.bytes += done.bytes;
  }
  return false;
}

/** Adds a day to each file no page named and starts the rest from 0, in one transaction with when it was done. Says whether the counts go on, start for the first time, or start again after a gap. */
async function countDay(pool: pg.Pool, workspaceId: string, files: readonly string[], named: readonly string[], now: Date): Promise<"on" | "first" | "again"> {
  return inTransaction(pool, async (db) => {
    // One at a time, and never twice in a day, even by two servers: the lock above is lost with its connection.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('app.file_check:' || $1))", [workspaceId]);
    const last = await db.query<{ checked_at: Date }>("SELECT checked_at FROM app.file_check WHERE workspace_id = $1", [workspaceId]);
    const before = last.rows[0]?.checked_at;
    if (before !== undefined && before <= now && now.getTime() - before.getTime() < COUNT_EVERY_MS) throw new Stopped();
    const restart = before === undefined || now.getTime() - before.getTime() > RESTART_AFTER_MS || before > now;
    // Only rows that change, in one order, and none something else holds (a page being deleted with its files), so
    // this never waits for a deletion that waits for it. A day not added is only a day longer.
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
    // A row not set back to 0 is another matter: tomorrow its old count would be believed, and the file could go days
    // after it left its page. Then none of this counts, and all of it is tried again in an hour.
    const old = await db.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND id = ANY($2) AND unused_days > 0 AND ($4 OR id = ANY($3)) LIMIT 1", [workspaceId, files, named, restart]);
    if (old.rowCount !== 0) throw new RowsHeld();
    await db.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET checked_at = EXCLUDED.checked_at", [workspaceId, now]);
    return before === undefined ? "first" : restart ? "again" : "on";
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
      `DELETE FROM app.attachment WHERE id IN (SELECT a.id FROM app.attachment a WHERE a.id = ANY($1) AND a.unused_days >= ${ENOUGH} ORDER BY a.id FOR UPDATE SKIP LOCKED) RETURNING size`,
      [due.filter((id) => !found.has(id))],
    );
    return { deleted: gone.rows.length, bytes: gone.rows.reduce((n, r) => n + Number(r.size), 0) };
  });
}

/**
 * How the checks are going. `behind`: a workspace whose check hasn't got to its end for `RESTART_AFTER_MS`, with when it
 * last did, or that has had files so long and never been checked. `yet`: how many were never checked, and are newer.
 */
export type CheckStatus = { workspaces: number; yet: number; behind: { workspaceId: string; since: Date | null }[] };
export async function checkStatus(pool: pg.Pool, now = new Date()): Promise<CheckStatus> {
  const { rows } = await pool.query<{ id: string; completed_at: Date | null; oldest: Date }>(
    `SELECT w.id, c.completed_at, (SELECT min(a.created_at) FROM app.attachment a WHERE a.workspace_id = w.id) AS oldest
       FROM app.workspace w LEFT JOIN app.file_check c ON c.workspace_id = w.id
      WHERE w.deleted_at IS NULL AND EXISTS (SELECT 1 FROM app.attachment a WHERE a.workspace_id = w.id) ORDER BY c.completed_at NULLS FIRST, w.id`,
  );
  const behind = rows.filter((r) => now.getTime() - (r.completed_at ?? r.oldest).getTime() > RESTART_AFTER_MS);
  return { workspaces: rows.length, yet: rows.filter((r) => r.completed_at === null && !behind.includes(r)).length, behind: behind.map((r) => ({ workspaceId: r.id, since: r.completed_at })) };
}

/** The files waiting in each workspace, for `admin unused-files`: totals, so nobody's Private page is given away. */
export type Waiting = { workspaceId: string; files: number; bytes: number; checkedAt: Date; keptByHistory: number; /** The checks the next to go has left. */ checksLeft: number };
export async function filesWaiting(pool: pg.Pool): Promise<Waiting[]> {
  const { rows } = await pool.query<{ id: string; files: number; bytes: string; checked_at: Date; kept: number; left: number | null }>(
    `SELECT a.workspace_id AS id, count(*)::int AS files, app.workspace_removed_bytes(a.workspace_id)::text AS bytes, c.checked_at,
            count(v.id)::int AS kept, min(${ENOUGH} - a.unused_days) FILTER (WHERE v.id IS NULL)::int AS left
       FROM app.attachment a JOIN app.file_check c USING (workspace_id) JOIN app.workspace w ON w.id = a.workspace_id
       LEFT JOIN page_bodies.page_history v ON v.id = a.kept_by_version AND v.taken_at = a.kept_by_taken
      WHERE a.unused_days > 0 AND w.deleted_at IS NULL GROUP BY a.workspace_id, c.checked_at ORDER BY a.workspace_id`,
  );
  return rows.map((r) => ({ workspaceId: r.id, files: r.files, bytes: Number(r.bytes), checkedAt: r.checked_at, keptByHistory: r.kept, checksLeft: r.left ?? CHECKS_TO_DELETE }));
}

/** The first day a file can go that has so many checks left, if every one until then finds it unused. */
export const canGoFrom = (checksLeft: number, checkedAt: Date): Date => new Date(checkedAt.getTime() + Math.max(1, checksLeft) * COUNT_EVERY_MS);

/** One workspace's waiting files, those nearest to going first. */
export type WaitingFile = { id: string; size: number; days: number; checksLeft: number; /** Its page was deleted, and nothing has shown it since: it doesn't count toward storage. */ alone: boolean; keptByHistory: boolean; checkedAt: Date };
export async function filesWaitingIn(pool: pg.Pool, workspaceId: string): Promise<WaitingFile[]> {
  const { rows } = await pool.query<{ id: string; size: string; days: number; left: number; alone: boolean; kept: boolean; checked_at: Date }>(
    `SELECT a.id, a.size::text, a.unused_days AS days, ${ENOUGH} - a.unused_days AS left, a.after_page IS NOT DISTINCT FROM 'alone' AS alone, v.id IS NOT NULL AS kept, c.checked_at
       FROM app.attachment a JOIN app.file_check c USING (workspace_id) LEFT JOIN page_bodies.page_history v ON v.id = a.kept_by_version AND v.taken_at = a.kept_by_taken
      WHERE a.workspace_id = $1 AND a.unused_days > 0 ORDER BY ${ENOUGH} - a.unused_days, a.id`,
    [workspaceId],
  );
  return rows.map((r) => ({ id: r.id, size: Number(r.size), days: r.days, checksLeft: r.left, alone: r.alone, keptByHistory: r.kept, checkedAt: r.checked_at }));
}

/**
 * Starts every count again, after a backup is restored: devices then have the whole time to send what they hold, for a
 * file whose page was deleted too.
 */
export async function resetCounts(pool: pg.Pool): Promise<number> {
  return inTransaction(pool, async (db) => {
    const { rowCount } = await db.query("UPDATE app.attachment SET unused_days = 0 WHERE unused_days > 0");
    await db.query("UPDATE app.attachment SET after_page = 'shown' WHERE page_id IS NULL AND after_page IS DISTINCT FROM 'shown'");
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
    // First, as whatever deletes pages does: its deletion takes the same rows, in an order of its own.
    await lockWorkspaces(db, [workspaceId]);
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

/** The operator is told again of checks still behind after this long. */
export const TELL_EVERY_MS = 24 * HOUR_MS;

export type RemovedFilesOptions = Omit<CleanOptions, "stopped"> & {
  log: (message: string) => void;
  /** Emails the operator that checks are behind, as nobody reads the log; absent, only the log says so. */
  tell?: ((subject: string, text: string) => Promise<void>) | undefined;
};

/**
 * Runs the check hourly, never twice at once, and tells the operator of a workspace whose check hasn't got to its end
 * for two days. That is also looked at when the server starts, for one that never stays up the hour the check waits:
 * then only of workspaces that were checked before, as a new deployment's never were. `stop` waits for the read or
 * deletion under way.
 */
export function startRemovedFiles(options: RemovedFilesOptions, everyMs = LOOK_EVERY_MS): { stop: () => Promise<void> } {
  const { pool, log, tell, now = () => new Date() } = options;
  let stopping = false;
  let told: number | null = null;
  let running: Promise<void> | null = null;
  const tellBehind = async (starting: boolean) => {
    const at = now().getTime();
    if (stopping || (told !== null && at - told < TELL_EVERY_MS)) return;
    const { behind } = await checkStatus(pool, now());
    const late = behind.filter((b) => !starting || b.since !== null);
    if (late.length === 0) return;
    const text = `Removed files haven't been checked to the end for over 2 days in ${late.length} ${late.length === 1 ? "workspace" : "workspaces"}, so none are deleted there and they keep counting toward storage:\n${late
      .slice(0, 20)
      .map((b) => `- ${b.workspaceId}: ${b.since === null ? "never" : `last at ${b.since.toISOString()}`}`)
      .join("\n")}${late.length > 20 ? `\n- and ${late.length - 20} more` : ""}\n\nThe server's log says why, in lines with "removed files". No line at all means the server isn't up for an hour at a time. You'll be told each day while this lasts.`;
    log(text);
    await tell?.("checks are behind", text);
    told = at;
  };
  const run = (work: () => Promise<void>) => {
    running ??= work()
      .catch((error: unknown) => log(`checking for removed files failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        running = null;
      });
  };
  run(() => tellBehind(true));
  const timer = setInterval(
    () =>
      run(async () => {
        try {
          const n = await cleanRemovedFiles({ ...options, stopped: () => stopping });
          // A line for each hour that had any due, so a log without one means it isn't working.
          if (n.workspaces + n.failed > 0) log(`checked ${n.workspaces} workspaces for removed files: ${n.deleted} deleted, ${n.bytes} bytes; ${n.failed} failed${n.restarted === 0 ? "" : `; the counts started again in ${n.restarted}, unchecked for over 2 days`}`);
        } finally {
          await tellBehind(false);
        }
      }),
    everyMs,
  );
  timer.unref();
  return {
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      await running;
    },
  };
}
