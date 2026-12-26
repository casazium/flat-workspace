import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { DiskFiles } from "../attachments/files.ts";
import { NO_ROOM, type ExportFiles } from "./files.ts";
import { workerHost, type BuildHost } from "./host.ts";
import { endExport, ENTITLED, ExportProblem, loadExport, MAX_ATTEMPTS, MAX_RUNNING, READY_HOURS, RECORD_DAYS, type ExportJob } from "./jobs.ts";
import { takeSnapshot } from "./snapshot.ts";
import { lookBeforeExport } from "../attachments/shown.ts";

/**
 * Runs export jobs in the API process (docs/design/workspace-export.md, "Making the export"; decision 0120), at most
 * MAX_RUNNING at once across every server. A job is claimed with a lease and a token of its own: the server renews the
 * lease while it works, and another server, or this one after a restart, starts a lapsed job again from the top. Each
 * renewal also asks whether the job was cancelled and whether the person may still have it, and stops if not.
 *
 * The same tick, every minute, deletes exports past their day, and those whose person was removed, demoted or deleted.
 */

export const LEASE_S = 60;
export const RENEW_MS = 5_000;
export const POLL_MS = 60_000;
export const SERVER_PROBLEM = "The export stopped because of a problem on the server. Try again; if it stops again, tell whoever runs the server.";
export const NO_LONGER_YOURS = "Your role in this workspace changed, so this export was deleted.";
export const REPLACED = "A newer export replaced this one.";
export const EXPIRED = `Exports are kept for ${READY_HOURS} hours.`;

export type ExportRunnerDeps = {
  readonly pool: pg.Pool;
  readonly exports: ExportFiles;
  readonly files: DiskFiles;
  /** Whether files are checked for malware on this server: one not checked yet is then left out. */
  readonly scanned: boolean;
  readonly host?: BuildHost;
  readonly log?: (message: string, error?: unknown) => void;
  readonly renewMs?: number;
};

/** Why a running export was stopped from outside: it was cancelled or taken over, or this server is closing. */
class Stopped extends Error {
  override name = "Stopped";
}

export class ExportRunner {
  private readonly deps: ExportRunnerDeps;
  private readonly host: BuildHost;
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private filling: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(deps: ExportRunnerDeps) {
    this.deps = deps;
    this.host = deps.host ?? workerHost();
  }

  /** Looks for work and for exports to delete, now and then every minute. */
  start(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref();
  }

  private tick(): void {
    void this.kick();
    void sweepExports(this.deps.pool, this.deps.exports).catch((error: unknown) => this.deps.log?.("exports: deleting old exports failed", error));
  }

  /** Starts every job there is room to run. Resolves once they are started, not finished. */
  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.again = true;
    this.filling ??= (async () => {
      try {
        while (this.again && !this.stopped) {
          this.again = false;
          for (let job = await this.claim(); job !== null; job = await this.claim()) this.launch(job);
        }
      } catch (error) {
        this.deps.log?.("exports: looking for work failed", error);
      } finally {
        this.filling = null;
      }
    })();
    return this.filling;
  }

  /** Resolves when nothing is running here and nothing is waiting that this server could start; for tests and stopping. */
  async idle(): Promise<void> {
    while (this.filling !== null || this.active.size > 0) await Promise.all([this.filling, ...[...this.active.values()].map((a) => a.done)]);
  }

  /** Stops a job running here at once; one on another server stops at its next renewal. */
  abort(id: string): void {
    this.active.get(id)?.abort.abort(new Stopped("cancelled"));
  }

  /** Stops taking jobs, and lets go of those running, for the next server to start again at once. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    await this.filling;
    for (const { abort } of this.active.values()) abort.abort(new Stopped("closing"));
    await this.idle();
  }

  private launch(job: ExportJob): void {
    const abort = new AbortController();
    const done = this.run(job, abort).finally(() => {
      this.active.delete(job.id);
      void this.kick();
    });
    this.active.set(job.id, { abort, done });
  }

  private async claim(): Promise<ExportJob | null> {
    if (this.stopped || this.active.size >= MAX_RUNNING) return null;
    const token = randomBytes(16).toString("hex");
    const client = await this.deps.pool.connect();
    try {
      await client.query("BEGIN");
      // One of this server's own whose lease lapsed, as when the database was away, is still being made here.
      // Servers claim one after the other, so together they never run more than MAX_RUNNING.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.exports'))");
      const claimed = await client.query<{ id: string }>(
        `UPDATE app.export_job SET state = 'running', token = $1, lease_until = now() + make_interval(secs => $2), attempts = attempts + 1, done = 0, total = NULL
         WHERE id = (SELECT id FROM app.export_job WHERE state = 'queued' OR (state = 'running' AND lease_until < now() AND id <> ALL ($4)) ORDER BY created_at, id LIMIT 1 FOR UPDATE)
           AND (SELECT count(*) FROM app.export_job WHERE state = 'running' AND lease_until >= now()) < $3 RETURNING id`,
        [token, LEASE_S, MAX_RUNNING, [...this.active.keys()]],
      );
      const id = claimed.rows[0]?.id;
      const job = id === undefined ? null : await loadExport(client, id);
      await client.query("COMMIT");
      return job;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  private async run(job: ExportJob, abort: AbortController): Promise<void> {
    const { pool, exports, files, scanned, log } = this.deps;
    const token = job.token!;
    const { signal } = abort;
    const held = "id = $1 AND token = $2 AND state = 'running'";
    // Keeps the lease while the job is still wanted; anything else (cancelled, taken over, no longer theirs) stops it.
    let renewing = false;
    const renew = async () => {
      if (renewing) return;
      renewing = true;
      try {
        const kept = await pool.query(`UPDATE app.export_job j SET lease_until = now() + make_interval(secs => $3) WHERE ${held} AND ${ENTITLED}`, [job.id, token, LEASE_S]);
        if (kept.rowCount !== 1) abort.abort(new Stopped("no longer wanted"));
        else if (await exports.low()) abort.abort(new ExportProblem(NO_ROOM));
      } finally {
        renewing = false;
      }
    };
    const keeping = setInterval(() => void renew().catch(() => {}), this.deps.renewMs ?? RENEW_MS);
    let ready = false;
    try {
      if (job.attempts > MAX_ATTEMPTS) throw new ExportProblem(SERVER_PROBLEM);
      await exports.room(0);
      const dir = await exports.work(job.id, token);
      await lookBeforeExport(pool, job.workspaceId, signal);
      await takeSnapshot(pool, { workspaceId: job.workspaceId, userId: job.createdBy, scope: job.scope }, dir, {
        scanned,
        has: (workspaceId, hash) => files.has(workspaceId, hash),
        room: (bytes) => exports.room(bytes),
        signal,
      });
      const { bytes } = await this.host(
        { dir, out: exports.zip(job.id, token), files: files.root },
        {
          signal,
          report: (p) => void pool.query(`UPDATE app.export_job SET done = $3, total = $4 WHERE ${held}`, [job.id, token, p.done, p.total]).catch(() => {}),
        },
      );
      // Ready only if it is still this server's, and still the person's to have.
      const finished = await pool.query(
        `UPDATE app.export_job j SET state = 'ready', bytes = $3, finished_at = now(), expires_at = now() + make_interval(hours => $4), lease_until = NULL WHERE ${held} AND ${ENTITLED}`,
        [job.id, token, bytes, READY_HOURS],
      );
      ready = finished.rowCount === 1;
      if (ready) await this.replaceOlder(job);
    } catch (thrown) {
      const error: unknown = signal.aborted ? signal.reason : thrown;
      if (!(error instanceof Stopped)) {
        const theirs = error instanceof ExportProblem;
        if (!theirs) log?.(`exports: job ${job.id} failed`, error);
        await pool
          .query(`UPDATE app.export_job SET state = 'failed', problem = $3, finished_at = now(), lease_until = NULL WHERE ${held}`, [job.id, token, theirs ? error.message : SERVER_PROBLEM])
          .catch((e: unknown) => log?.(`exports: recording that job ${job.id} failed failed`, e));
      }
    } finally {
      clearInterval(keeping);
      await (ready ? exports.keepOnlyZip(job.id, token) : exports.removeWork(job.id, token)).catch((error: unknown) => log?.(`exports: deleting job ${job.id}'s snapshot failed`, error));
      // Let go of because this server is closing: not a failed attempt, so the next server starts it at once.
      if (this.stopped && !ready) {
        await pool.query(`UPDATE app.export_job SET state = 'queued', lease_until = NULL, attempts = greatest(attempts - 1, 0) WHERE ${held}`, [job.id, token]).catch(() => {});
      } else if (!ready) {
        // Stopped because the person may no longer have it: said, so it isn't taken up again.
        await pool.query(`UPDATE app.export_job j SET state = 'cancelled', problem = $3, finished_at = now(), lease_until = NULL WHERE ${held} AND NOT ${ENTITLED}`, [job.id, token, NO_LONGER_YOURS]).catch(() => {});
      }
    }
  }

  /** A person keeps one export of a workspace: the newest. */
  private async replaceOlder(job: ExportJob): Promise<void> {
    const { rows } = await this.deps.pool.query<{ id: string }>(
      `UPDATE app.export_job SET state = 'deleted', problem = $4 WHERE created_by = $1 AND workspace_id = $2 AND state = 'ready' AND id <> $3 RETURNING id`,
      [job.createdBy, job.workspaceId, job.id, REPLACED],
    );
    for (const { id } of rows) await this.deps.exports.remove(id);
  }
}

/**
 * Deletes exports past their day, those whose person may no longer have them, and files no live job owns (a deleted
 * account's rows are gone already). Rows change before files go, so nothing is offered for download once its file is.
 * Records of finished exports go after RECORD_DAYS; those of `admin export` are kept.
 */
export async function sweepExports(pool: pg.Pool, exports: ExportFiles): Promise<{ ended: number; folders: number; records: number }> {
  const ended = await pool.query(
    `UPDATE app.export_job j SET state = CASE WHEN j.state = 'ready' THEN 'deleted' ELSE 'cancelled' END,
       problem = CASE WHEN ${ENTITLED} THEN $1 ELSE $2 END, finished_at = coalesce(j.finished_at, now()), lease_until = NULL
     WHERE (j.state = 'ready' AND j.expires_at <= now()) OR (j.state IN ('queued', 'running', 'ready') AND NOT ${ENTITLED})`,
    [EXPIRED, NO_LONGER_YOURS],
  );
  const folders = await exports.sweep(async (ids) => {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM app.export_job WHERE id = ANY($1) AND state IN ('queued', 'running', 'ready')", [ids]);
    return new Set(rows.map((r) => r.id));
  });
  const records = await pool.query("DELETE FROM app.export_job WHERE state NOT IN ('queued', 'running', 'ready') AND operator IS NULL AND finished_at < now() - make_interval(days => $1)", [RECORD_DAYS]);
  return { ended: ended.rowCount ?? 0, folders, records: records.rowCount ?? 0 };
}

/** Cancels an export being made, or deletes one that is ready, and its files here. Whether there was anything to end. */
export async function discardExport(pool: pg.Pool, exports: ExportFiles, runner: ExportRunner | null, job: ExportJob): Promise<boolean> {
  const cancelled = await endExport(pool, job.id, ["queued", "running"], "cancelled", "You cancelled this export.");
  const deleted = !cancelled && (await endExport(pool, job.id, ["ready"], "deleted", "You deleted this export."));
  if (cancelled) runner?.abort(job.id);
  if (deleted) await exports.remove(job.id);
  return cancelled || deleted;
}
