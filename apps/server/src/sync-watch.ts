import type pg from "pg";

/**
 * Watching that row sync moves (decision 0186). PowerSync's liveness probe says its process runs, not that changes reach
 * anyone: its replication can stop without an error while the probe stays green, and devices then keep showing old rows.
 *
 * So every minute the server writes a marker to the write-ahead log and looks whether PowerSync has got past the last
 * one. The marker is the message PowerSync writes to keep itself moving on a quiet database: it changes no row, reaches
 * no device, and PowerSync answers it by moving its checkpoint, so a quiet database isn't mistaken for a stopped sync.
 * What is read is the checkpoint devices are given (`powersync.sync_rules.last_checkpoint_lsn`), as PowerSync 1.29.1
 * keeps it; the image is pinned by digest, and the tests run against it.
 *
 * Sync has stalled when a marker waits and the checkpoint hasn't moved at all for STALLED_AFTER_MS. One that is behind
 * but moving, as after a large import, hasn't.
 */

/** How often the watcher looks. */
export const LOOK_EVERY_MS = 60_000;
/** With a marker waiting and no movement for this long, sync has stalled. A change usually arrives within a second. */
export const STALLED_AFTER_MS = 5 * 60_000;
/**
 * The same while PowerSync has no copy to give devices yet: a new deployment's first copy moves no checkpoint until it
 * is done.
 */
export const FIRST_COPY_MS = 60 * 60_000;
/** How long sync must move before "moving again" is told, so one that comes and goes isn't told of each time. */
export const WELL_AFTER_MS = 10 * 60_000;
/** A stall still there is told again after this long. */
export const REMIND_HOURS = 24;
/**
 * After "moving again", another stop is told no sooner than this. Two servers can disagree, one of them unable to read
 * PowerSync's storage, and would otherwise email in turns for as long as they do.
 */
export const AGAIN_HOURS = 6;
/** One whose email failed is tried again after this long. */
const RETRY_HOURS = 1;
/** A query not answered in this long has failed. */
export const ANSWER_WITHIN_MS = 15_000;
/** Stopping waits no longer than this for a look in progress: what it holds is let go when the process ends. */
export const STOP_WITHIN_MS = 2_000;
const UNDEFINED_TABLE = "42P01";

/** `starting`: too early to say. `behind`: a marker waits, not for long enough to worry. */
export type SyncState = "starting" | "moving" | "behind" | "stalled";
export type SyncStatus = {
  state: SyncState;
  /** Seconds without movement while a marker waits. */
  waitedS: number;
  /** When the checkpoint was last seen to pass a marker. */
  passedAt: string | null;
};

type Db = Pick<pg.Pool, "query">;
/** A query that pg gives up on, with its connection, after ANSWER_WITHIN_MS: one only waited for less would keep it. */
const within = (text: string, values: unknown[] = []): pg.QueryConfig => ({ text, values, query_timeout: ANSWER_WITHIN_MS }) as pg.QueryConfig;

/** The checkpoint devices are given, or null while PowerSync has no active copy: not finished, or its tables not made.
 * PowerSync goes on giving out an ERRORED copy, one whose replication it has given up, while it makes the next.
 */
export async function checkpointOf(storage: Db): Promise<string | null> {
  try {
    const { rows } = await storage.query<{ lsn: string | null }>(
      within("SELECT last_checkpoint_lsn AS lsn FROM powersync.sync_rules WHERE state IN ('ACTIVE', 'ERRORED') ORDER BY id DESC LIMIT 1"),
    );
    return rows[0]?.lsn ?? null;
  } catch (error) {
    if ((error as { code?: unknown }).code === UNDEFINED_TABLE) return null;
    throw error;
  }
}

/** `work`, or an error once ANSWER_WITHIN_MS has gone by: a database that hangs must count as one that doesn't
 * answer, also when it is a free connection that is waited for.
 */
async function answered<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ANSWER_WITHIN_MS / 1000} seconds`)), ANSWER_WITHIN_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Writes a marker, and answers its place in the write-ahead log. */
export async function mark(app: Db): Promise<string> {
  return (await app.query<{ lsn: string }>(within("SELECT pg_logical_emit_message(false, 'powersync', 'ping')::text AS lsn"))).rows[0]!.lsn;
}

/** A place in the write-ahead log as a number, from Postgres's "16/B374D848" or PowerSync's "00000016/B374D848". */
export function lsnNumber(lsn: string): bigint {
  const parts = /^([0-9A-F]{1,8})\/([0-9A-F]{1,8})$/i.exec(lsn);
  if (parts === null) throw new RangeError("not a place in the write-ahead log");
  return (BigInt(`0x${parts[1]}`) << 32n) + BigInt(`0x${parts[2]}`);
}

/** The email about a stall, or its end. */
export function syncMail(stalled: boolean, minutes = 0): { subject: string; text: string } {
  return stalled
    ? {
        subject: "changes have stopped reaching people's devices",
        text: [
          `PowerSync hasn't moved for ${minutes} minutes. People's own changes are saved, but nobody sees new ones to the page list, databases or comments. Text typed in pages isn't affected.`,
          "Look at the powersync service's log. If it says that it is making a new copy, let it finish. If not, restart the service: it picks up where it stopped. If that doesn't help, see whether the database's disk is full.",
          "See deploy/production.md. You'll be told again in a day if this lasts, and when it's over.",
        ].join("\n\n"),
      }
    : { subject: "changes are reaching people's devices again", text: `PowerSync is moving again, and has been for ten minutes. Devices catch up by themselves. If it stops again in the next ${AGAIN_HOURS} hours, only /api/health/sync says so at once.` };
}

export type SyncWatchDeps = {
  pool: pg.Pool;
  storage: pg.Pool;
  /** Emails the operator; null when there is nobody to tell, and a stall is then only logged and answered. */
  send: ((subject: string, text: string) => Promise<void>) | null;
  log?: (message: string, error?: unknown) => void;
  now?: () => Date;
};

export type SyncWatch = {
  status(): SyncStatus;
  /** Looks once; resolves with what was found, once any email is sent. */
  check(): Promise<SyncStatus>;
  /** Starts looking every LOOK_EVERY_MS, first at once. */
  start(): void;
  /** Stops looking; resolves once a look in progress has finished, or after STOP_WITHIN_MS. */
  stop(): Promise<void>;
};

export function watchSync({ pool, storage, send, log = (message, error) => console.error(message, error ?? ""), now = () => new Date() }: SyncWatchDeps): SyncWatch {
  /** The oldest marker PowerSync hasn't passed. */
  let waiting: bigint | null = null;
  let seen: bigint | null = null;
  /** PowerSync has said it has no copy to give yet, and none has been seen. */
  let copying = false;
  /** A stall the operator knows of was there when this server started, and nothing has moved since. */
  let carried = false;
  let stopped = false;
  let waited = 0;
  let well = 0;
  let lookedAt: number | null = null;
  let status: SyncStatus = { state: "starting", waitedS: 0, passedAt: null };
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<SyncStatus> | null = null;

  async function look(): Promise<SyncStatus> {
    const at = now().getTime();
    // Only time that was watched counts: after the machine slept, both services wake together, and one that hasn't
    // caught up in its first moment hasn't stalled.
    const first = lookedAt === null;
    const passed = lookedAt === null ? 0 : Math.min(Math.max(0, at - lookedAt), 2 * LOOK_EVERY_MS);
    lookedAt = at;

    // A checkpoint that can't be read counts as one that didn't move: devices may be getting nothing either.
    let checkpoint = seen;
    let read = true;
    try {
      const found = await answered(checkpointOf(storage));
      checkpoint = found === null ? null : lsnNumber(found);
    } catch (error) {
      read = false;
      log("server: sync: PowerSync's checkpoint can't be read", error);
    }
    // When the whole database is down, that is what's wrong. PowerSync waits two minutes before it tries again, so its
    // five minutes start once the database is back.
    const down = !read && !(await answers());
    // Any change counts, also a lower one: PowerSync's storage was made anew.
    const moved = read && checkpoint !== null && checkpoint !== seen;
    // A checkpoint that stands still beyond the log's end passes nothing: a restored database's log starts lower.
    const reached = moved && waiting !== null && checkpoint! >= waiting;
    if (read) {
      seen = checkpoint;
      copying = checkpoint === null && status.passedAt === null;
    }
    const before = status.state;
    if (waiting === null || moved) waited = 0;
    else if (!down) waited += passed;
    else if (before !== "stalled") waited = 0;
    if (first && (carried = await known())) waited = STALLED_AFTER_MS;
    else if (moved) carried = false;
    if (reached) waiting = null;

    const patience = copying ? FIRST_COPY_MS : STALLED_AFTER_MS;
    const state: SyncState = carried || waited >= patience ? "stalled" : reached ? "moving" : status.passedAt === null ? "starting" : waiting === null ? before : "behind";
    well = state === "moving" ? well + passed : 0;
    status = { state, waitedS: Math.round(waited / 1000), passedAt: reached ? new Date(at).toISOString() : status.passedAt };
    if (stopped) return status;
    if (state !== before && state === "stalled") log(`server: sync: PowerSync hasn't moved for ${Math.round(waited / 60_000)} minutes`);
    if (state !== before && before === "stalled") log("server: sync: PowerSync is moving again");

    if (waiting === null) {
      try {
        waiting = lsnNumber(await answered(mark(pool)));
      } catch (error) {
        // The database is down, which /api/health says; there is nothing for sync to pass.
        log("server: sync: a marker can't be written", error);
      }
    }
    if (send !== null) await tell(send);
    return status;
  }

  const answers = () =>
    answered(pool.query(within("SELECT 1"))).then(
      () => true,
      () => false,
    );
  /** Has the operator been told of a stall, and not of its end? */
  const known = () =>
    answered(pool.query(within("SELECT 1 FROM meta.mail_alert WHERE about = 'sync-open'"))).then(
      ({ rowCount }) => rowCount !== 0,
      () => false,
    );

  /**
   * Tells of a stall once a day, and once of its end, whichever server gets there first. In `meta.mail_alert`, 'sync'
   * says when a stall may be told next, and 'sync-open' is there while the operator knows of one and not of its end.
   */
  async function tell(email: NonNullable<typeof send>): Promise<void> {
    try {
      if (status.state === "stalled") {
        // Claimed for RETRY_HOURS and noted once it's sent, so one that fails is tried again (as in mail-limit.ts).
        const claimed = await answered(
          pool.query(
            within(
              `INSERT INTO meta.mail_alert AS a (about, again_at) VALUES ('sync', now() + make_interval(hours => $1))
               ON CONFLICT (about) DO UPDATE SET again_at = EXCLUDED.again_at WHERE a.again_at <= now()`,
              [RETRY_HOURS],
            ),
          ),
        );
        if (claimed.rowCount === 0) return;
        const { subject, text } = syncMail(true, Math.round(waited / 60_000));
        await email(subject, text);
        await note(["sync", "sync-open"], REMIND_HOURS);
      } else if (well >= WELL_AFTER_MS) {
        if ((await answered(pool.query(within("DELETE FROM meta.mail_alert WHERE about = 'sync-open'")))).rowCount === 0) return;
        const { subject, text } = syncMail(false);
        try {
          await email(subject, text);
        } catch (error) {
          // Put back, so the next look tries again.
          await note(["sync-open"], REMIND_HOURS);
          throw error;
        }
        await note(["sync"], AGAIN_HOURS);
      }
    } catch (error) {
      log("server: sync: telling the operator failed", error);
    }
  }

  const note = (about: string[], hours: number) =>
    answered(
      pool.query(
        within(
          `INSERT INTO meta.mail_alert (about, again_at) SELECT unnest($1::text[]), now() + make_interval(hours => $2)
           ON CONFLICT (about) DO UPDATE SET again_at = EXCLUDED.again_at`,
          [about, hours],
        ),
      ),
    );

  function check(): Promise<SyncStatus> {
    // One look at a time: a slow one isn't overlapped by the next tick.
    running ??= look().finally(() => (running = null));
    return running;
  }

  return {
    status: () => status,
    check,
    start() {
      if (timer !== null) return;
      const tick = () => void check().catch((error: unknown) => log("server: sync: looking failed", error));
      tick();
      timer = setInterval(tick, LOOK_EVERY_MS);
      timer.unref();
    },
    async stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      stopped = true;
      if (running === null) return;
      let limit: NodeJS.Timeout | undefined;
      await Promise.race([running.catch(() => {}), new Promise((resolve) => (limit = setTimeout(resolve, STOP_WITHIN_MS)))]);
      clearTimeout(limit);
    },
  };
}
