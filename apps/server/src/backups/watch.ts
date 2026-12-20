import type pg from "pg";

/**
 * Watching the backups (M7 PR 5; docs/design/m7-beta.md, "Backups and the restore drill"; decision 0093). The backup
 * jobs in deploy/backup record each run in `meta.backup_run`; Postgres says how archiving goes. Every 15 minutes the
 * server looks, and emails the operator when something starts going wrong, each day while it lasts, and when it ends.
 * If the bucket is down, the write-ahead log piles up until Postgres stops on a full disk, so that is caught early.
 */

/** A kind of backup with no success for this long is missed: a day, and two hours for a slow run. */
export const MISSED_HOURS = 26;
/** The weekly check of the files' backup, read back: missed after a week and a day. */
export const CHECK_MISSED_HOURS = 8 * 24;
/** How often the watcher looks. */
export const WATCH_EVERY_MS = 15 * 60 * 1000;
/** A problem still there is told again after this long. */
export const REMIND_EVERY_MS = 24 * 60 * 60 * 1000;
/**
 * How long everything must stay well before "working again" is told. Until then a problem that comes back isn't new,
 * so archiving that fails on and off is told once a day, not every half hour.
 */
export const RESOLVED_AFTER_MS = 60 * 60 * 1000;
/** Backup runs are kept this long. */
export const BACKUP_RUN_KEEP_DAYS = 90;

/** What must succeed, and how often: each a set of `meta.backup_run` kinds, any of which counts. */
const EXPECTED: ReadonlyArray<{ key: string; name: string; kinds: readonly string[]; hours: number }> = [
  { key: "missed:pgbackrest", name: "the database's backup (pgBackRest)", kinds: ["pgbackrest_full", "pgbackrest_diff"], hours: MISSED_HOURS },
  { key: "missed:pg_dump", name: "the database's nightly dump", kinds: ["pg_dump"], hours: MISSED_HOURS },
  { key: "missed:files", name: "the attachments' backup (restic)", kinds: ["files"], hours: MISSED_HOURS },
  { key: "missed:files_check", name: "the weekly check of the attachments' backup", kinds: ["files_check"], hours: CHECK_MISSED_HOURS },
  // Pruning is what makes deleted data leave the backups within 35 days, as the delete screens promise.
  { key: "missed:prune", name: "pruning the dumps' and attachments' backups", kinds: ["prune"], hours: MISSED_HOURS },
];

export type BackupProblem = { key: string; text: string };

const hours = (ms: number) => Math.round(ms / (60 * 60 * 1000));
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** What is wrong with the backups now: empty when all is well. */
export async function backupProblems(db: Pick<pg.ClientBase, "query">, now: Date, { walLimitBytes }: { walLimitBytes: number }): Promise<BackupProblem[]> {
  const problems: BackupProblem[] = [];
  const { rows: archiver } = await db.query<{ mode: string; failing: boolean; last_failed_wal: string | null; last_failed_time: Date | null }>(
    `SELECT current_setting('archive_mode') AS mode,
            last_failed_time IS NOT NULL AND (last_archived_time IS NULL OR last_failed_time > last_archived_time) AS failing,
            last_failed_wal, last_failed_time
       FROM pg_stat_archiver`,
  );
  const a = archiver[0]!;
  if (a.mode === "off") problems.push({ key: "archiving:off", text: "Archiving is off: the write-ahead log isn't backed up, so the database can't be restored to a moment." });
  else if (a.failing) {
    problems.push({
      key: "archiving:failing",
      text: `Archiving is failing: ${a.last_failed_wal ?? "a segment"} couldn't be archived (last at ${a.last_failed_time!.toISOString()}). Until it works again, the write-ahead log piles up on the database's disk.`,
    });
  }
  try {
    const { rows } = await db.query<{ bytes: string }>("SELECT coalesce(sum(size), 0)::bigint AS bytes FROM pg_ls_waldir()");
    const bytes = Number(rows[0]!.bytes);
    if (bytes > walLimitBytes) problems.push({ key: "wal:large", text: `The write-ahead log is ${gb(bytes)}, over ${gb(walLimitBytes)}: Postgres stops when its disk fills.` });
  } catch (error) {
    // pg_ls_waldir needs a superuser, pg_monitor, or its own grant, which db-setup gives the services' role (decision 0109).
    problems.push({ key: "wal:unreadable", text: `The write-ahead log's size can't be read: ${(error as Error).message}` });
  }
  const { rows: runs } = await db.query<{ kind: string; ok: boolean; finished_at: Date; detail: string }>(
    `SELECT DISTINCT ON (kind, ok) kind, ok, finished_at, detail FROM meta.backup_run ORDER BY kind, ok, finished_at DESC`,
  );
  // When backups began: a kind that has never succeeded has its whole window from then, as the nightly ones first run
  // up to a day after setting up. With no run at all, nothing has begun, which is told at once.
  const { rows: first } = await db.query<{ began: Date | null }>("SELECT min(started_at) AS began FROM meta.backup_run");
  const began = first[0]?.began ?? null;
  for (const expected of EXPECTED) {
    const mine = runs.filter((r) => expected.kinds.includes(r.kind));
    const success = mine.filter((r) => r.ok).sort((x, y) => y.finished_at.getTime() - x.finished_at.getTime())[0];
    const failure = mine.filter((r) => !r.ok).sort((x, y) => y.finished_at.getTime() - x.finished_at.getTime())[0];
    const since = success === undefined ? null : now.getTime() - success.finished_at.getTime();
    const window = expected.hours * 60 * 60 * 1000;
    if (since !== null && since <= window) continue;
    if (since === null && began !== null && now.getTime() - began.getTime() <= window) continue;
    const last =
      success !== undefined
        ? `It last succeeded ${hours(since!)} hours ago, at ${success.finished_at.toISOString()}.`
        : began === null
          ? "No backup has run yet."
          : `It hasn't succeeded since backups began, at ${began.toISOString()}.`;
    const failed = failure === undefined || (success !== undefined && failure.finished_at < success.finished_at) ? "" : ` Its last run failed at ${failure.finished_at.toISOString()}: ${failure.detail || "no detail"}`;
    problems.push({ key: expected.key, text: `No successful run of ${expected.name} in ${expected.hours} hours. ${last}${failed}` });
  }
  return problems;
}

/** Deletes backup runs past `days`. */
export async function pruneBackupRuns(pool: pg.Pool, now: Date = new Date(), days = BACKUP_RUN_KEEP_DAYS): Promise<number> {
  const { rowCount } = await pool.query("DELETE FROM meta.backup_run WHERE finished_at < $1::timestamptz - make_interval(days => $2)", [now, days]);
  return rowCount ?? 0;
}

export type BackupWatchDeps = {
  pool: pg.Pool;
  walLimitBytes: number;
  /** Emails the operator. */
  send: (subject: string, text: string) => Promise<void>;
  log?: (message: string, error?: unknown) => void;
  now?: () => Date;
};

export type BackupWatch = {
  /** Looks once, telling what changed; resolves when the email is sent. */
  check(): Promise<{ problems: BackupProblem[]; told: boolean }>;
  /** Starts looking every `WATCH_EVERY_MS`, first at once. */
  start(): void;
  /** Stops looking; resolves once a look in progress has finished. */
  stop(): Promise<void>;
};

/** Emails when a problem starts, again each day while it lasts, and when all have been over for an hour. */
export function watchBackups(deps: BackupWatchDeps): BackupWatch {
  const log = deps.log ?? ((message: string, error?: unknown) => console.error(message, error ?? ""));
  const now = deps.now ?? (() => new Date());
  // When each problem was last told, kept until "working again" is told; empty after a restart, so the first look tells
  // everything open.
  const told = new Map<string, number>();
  // Since when nothing has been wrong, while something told is waiting to be told resolved.
  let clearSince: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<{ problems: BackupProblem[]; told: boolean }> | null = null;

  async function look(): Promise<{ problems: BackupProblem[]; told: boolean }> {
    const at = now();
    const problems = await backupProblems(deps.pool, at, { walLimitBytes: deps.walLimitBytes });
    const fresh = problems.filter((p) => !told.has(p.key));
    const due = problems.filter((p) => told.has(p.key) && at.getTime() - told.get(p.key)! >= REMIND_EVERY_MS);
    if (problems.length > 0) clearSince = null;
    else if (told.size > 0) clearSince ??= at.getTime();
    const resolved = problems.length === 0 && told.size > 0 && at.getTime() - clearSince! >= RESOLVED_AFTER_MS;
    if (fresh.length === 0 && due.length === 0 && !resolved) return { problems, told: false };
    const subject = problems.length === 0 ? "backups are working again" : fresh.length > 0 ? `${problems.length} problem${problems.length === 1 ? "" : "s"} with backups` : "backups still need a look";
    const text =
      problems.length === 0
        ? "Everything told before is resolved: every backup has run in time and archiving works."
        : `${problems.map((p) => `- ${p.text}`).join("\n")}\n\nSee deploy/backup.md. You'll be told again in a day if this lasts, and when it's resolved.`;
    log(`server: backups: ${subject}${problems.length === 0 ? "" : `: ${problems.map((p) => p.key).join(", ")}`}`);
    try {
      await deps.send(subject, text);
    } catch (error) {
      // Not counted as told, so the next look tries again.
      log("server: backups: emailing the operator failed", error);
      return { problems, told: false };
    }
    if (resolved) {
      told.clear();
      clearSince = null;
    }
    for (const p of [...fresh, ...due]) told.set(p.key, at.getTime());
    return { problems, told: true };
  }

  function check() {
    // One look at a time: a slow one isn't overlapped by the next tick.
    running ??= look().finally(() => (running = null));
    return running;
  }

  return {
    check,
    start() {
      if (timer !== null) return;
      const tick = () => void check().catch((error: unknown) => log("server: backups: looking at the backups failed", error));
      tick();
      timer = setInterval(tick, WATCH_EVERY_MS);
      timer.unref();
    },
    async stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      await running?.catch(() => {});
    },
  };
}
