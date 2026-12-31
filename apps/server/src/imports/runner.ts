import type { ImportHost } from "@workspace/import";
import type pg from "pg";
import { ENDED_PREVIEW_SQL, KEEP_DAYS, loadJob, OPEN_DAYS, OPEN_STATES, transition, type Job } from "./jobs.ts";
import { readJob } from "./read.ts";
import type { RawFiles } from "./raw.ts";
import { writeJob, type WriteDeps } from "./write.ts";

/**
 * Runs import jobs in the API process (docs/design/m4-import.md, "Jobs"; decision 0061), one at a time. A job is
 * claimed with a lease: the server renews it while working, and another server, or this one after a restart, takes
 * over a job whose lease has lapsed. Reading starts again from the top (the journal leaves out a file that brought the
 * server down); writing resumes from the job's cursor.
 */

export const LEASE_S = 120;
export const RENEW_MS = 30_000;
export const POLL_MS = 60_000;
/** What a member reads when a job stops for a reason that isn't theirs. */
export const SERVER_PROBLEM = "The import stopped because of a problem on the server. Nothing more will be written; start a new import to try again.";

export type RunnerDeps = Omit<WriteDeps, "renew" | "stopping"> & { host?: ImportHost };

export class ImportRunner {
  private readonly deps: RunnerDeps;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  /** Looks for work now (a job in `reading` or `writing` whose lease has lapsed), and then every minute. */
  start(): void {
    this.kick();
    this.timer = setInterval(() => this.kick(), POLL_MS);
    this.timer.unref();
  }

  /** Runs every claimable job; a kick while running makes it look again when it's done. */
  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          for (let job = await this.claim(); job !== null && !this.stopped; job = await this.claim()) await this.run(job);
        } while (this.again && !this.stopped);
      } catch (error) {
        this.deps.log?.("imports: looking for work failed", error);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Stops taking jobs, and waits for the one being run to reach its next batch or finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    await this.running;
  }

  private async claim(): Promise<Job | null> {
    const claimed = await this.deps.pool.query<{ id: string }>(
      `UPDATE app.import_job SET lease_until = now() + make_interval(secs => $1) WHERE id = (
         SELECT id FROM app.import_job WHERE state IN ('reading', 'writing') AND (lease_until IS NULL OR lease_until < now())
         ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING id`,
      [LEASE_S],
    );
    const id = claimed.rows[0]?.id;
    return id === undefined ? null : loadJob(this.deps.pool, id);
  }

  private async run(job: Job): Promise<void> {
    const { pool, raw } = this.deps;
    const renew = async () => {
      await pool.query("UPDATE app.import_job SET lease_until = now() + make_interval(secs => $2) WHERE id = $1 AND state IN ('reading', 'writing')", [job.id, LEASE_S]);
    };
    const keeping = setInterval(() => void renew().catch(() => {}), RENEW_MS);
    try {
      if (job.state === "reading") await readJob(pool, raw, job, this.deps.host);
      else await writeJob({ ...this.deps, renew, stopping: () => this.stopped }, job);
    } catch (error) {
      this.deps.log?.(`imports: job ${job.id} failed`, error);
      await transition(pool, job.id, ["reading", "writing"], "failed", { problem: SERVER_PROBLEM }).catch(() => {});
    } finally {
      clearInterval(keeping);
      const now = await loadJob(pool, job.id).catch(() => null);
      // A job that ended (done, failed, cancelled meanwhile) no longer needs its upload. One left open because this
      // server is stopping is let go at once, so the next server to start takes it over without waiting for the lease.
      if (now !== null && !OPEN_STATES.includes(now.state)) await raw.remove(job.id).catch(() => {});
      else if (this.stopped) await pool.query("UPDATE app.import_job SET lease_until = NULL WHERE id = $1", [job.id]).catch(() => {});
    }
  }
}

/** Deletes the raw files of a job that has ended, unless a server is still working on it (it deletes them itself). */
export async function removeIfIdle(pool: pg.Pool, raw: RawFiles, jobId: string): Promise<void> {
  const held = await pool.query("SELECT 1 FROM app.import_job WHERE id = $1 AND lease_until > now()", [jobId]);
  if ((held.rowCount ?? 0) === 0) await raw.remove(jobId);
}

/**
 * The daily clean-up: jobs left open (not being run) for OPEN_DAYS are cancelled, uploads no open job owns are
 * deleted, and ended jobs' records go after KEEP_DAYS (what they made keeps its import records).
 */
export async function sweepImports(pool: pg.Pool, raw: RawFiles): Promise<{ expired: number; folders: number; records: number }> {
  const expired = await pool.query<{ id: string }>(
    `UPDATE app.import_job SET state = 'cancelled', draft = NULL, preview = ${ENDED_PREVIEW_SQL}, problem = $2, finished_at = now(), updated_at = now(), lease_until = NULL
     WHERE state IN ('uploading', 'ready') AND updated_at < now() - make_interval(days => $1) RETURNING id`,
    [OPEN_DAYS, `Nothing happened to this import for ${OPEN_DAYS} days, so it was cancelled and its files deleted.`],
  );
  // A server from before 0198, still running beside this one, starts an import without clearing what was chosen for it.
  await pool.query("UPDATE app.import_job SET draft = NULL WHERE draft IS NOT NULL AND state <> 'ready'");
  const folders = await raw.sweep(async (id) => {
    const found = await pool.query("SELECT 1 FROM app.import_job WHERE id = $1 AND state = ANY($2)", [id, OPEN_STATES]);
    return (found.rowCount ?? 0) > 0;
  });
  const records = await pool.query("DELETE FROM app.import_job WHERE finished_at < now() - make_interval(days => $1)", [KEEP_DAYS]);
  return { expired: expired.rowCount ?? 0, folders, records: records.rowCount ?? 0 };
}
