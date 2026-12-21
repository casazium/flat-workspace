import type { Role } from "@workspace/access";
import { randomBytes } from "node:crypto";
import type pg from "pg";

/**
 * Export jobs' records and rules (docs/design/workspace-export.md, "Making the export"; decision 0120). Owners and
 * admins export the workspace as they see it, a member only their own Private pages, and a guest nothing. An export
 * belongs to the person who asked for it: only they see, download or delete it, and only while they still have the
 * role it was made with.
 */

export class ExportError extends Error {
  override name = "ExportError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Why a job stopped, in words for the person; anything else thrown is a problem on the server. */
export class ExportProblem extends Error {
  override name = "ExportProblem";
}

export type ExportScope = "workspace" | "private";
export type ExportState = "queued" | "running" | "ready" | "failed" | "cancelled" | "deleted";

export const EXPORT_ID = /^x_[A-Za-z0-9_-]{22}$/;
/** Exports one person may ask for in 24 hours. Failed ones aren't counted, up to MAX_ASKS_A_DAY of any kind. */
export const EXPORTS_A_DAY = 3;
export const MAX_ASKS_A_DAY = 10;
/** Exports running at once across every server. */
export const MAX_RUNNING = 2;
/** A ready export is deleted after this long. */
export const READY_HOURS = 24;
/** A finished export's record is deleted after this long. */
export const RECORD_DAYS = 30;
/** A job started this often without finishing is given up. */
export const MAX_ATTEMPTS = 3;

export const newExportId = (): string => `x_${randomBytes(16).toString("base64url")}`;

/** What a role may export, or null for nothing. */
export function scopeFor(role: Role): ExportScope | null {
  if (role === "owner" || role === "admin") return "workspace";
  return role === "member" ? "private" : null;
}

/**
 * SQL: whether the person who asked for export `j` may still have it: a current member of a workspace that isn't
 * deleted, with a role that could ask for its scope now. Checked when it is asked for, when it starts, while it runs,
 * at each download, and every minute for exports kept.
 */
export const ENTITLED = `EXISTS (SELECT 1 FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id
  WHERE m.workspace_id = j.workspace_id AND m.user_id = j.created_by AND m.removed_at IS NULL AND w.deleted_at IS NULL
    AND (m.role IN ('owner', 'admin') OR (j.scope = 'private' AND m.role = 'member')))`;

export type ExportJob = {
  id: string;
  workspaceId: string;
  createdBy: string;
  scope: ExportScope;
  state: ExportState;
  problem: string | null;
  done: number;
  total: number | null;
  bytes: number | null;
  attempts: number;
  token: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  expiresAt: Date | null;
};

const COLUMNS = `j.id, j.workspace_id AS "workspaceId", j.created_by AS "createdBy", j.scope, j.state, j.problem, j.done, j.total, j.bytes::float8 AS bytes,
  j.attempts, j.token, j.created_at AS "createdAt", j.finished_at AS "finishedAt", j.expires_at AS "expiresAt"`;

export async function loadExport(db: pg.Pool | pg.ClientBase, id: string): Promise<ExportJob | null> {
  return (await db.query<ExportJob>(`SELECT ${COLUMNS} FROM app.export_job j WHERE j.id = $1`, [id])).rows[0] ?? null;
}

/** The person's own export, or the same 404 for one that isn't theirs, isn't there, or isn't an id at all. */
export async function ownExport(db: pg.Pool | pg.ClientBase, id: string, userId: string): Promise<ExportJob> {
  const job = EXPORT_ID.test(id) ? await loadExport(db, id) : null;
  if (job === null || job.createdBy !== userId) throw new ExportError(404, "export not found");
  return job;
}

/** The export to download: the person's own, ready, not past its time, and still theirs by their role now. */
export async function downloadable(db: pg.Pool | pg.ClientBase, id: string, userId: string): Promise<ExportJob & { workspaceName: string }> {
  const found = EXPORT_ID.test(id)
    ? await db.query<ExportJob & { workspaceName: string }>(
        `SELECT ${COLUMNS}, ws.name AS "workspaceName" FROM app.export_job j JOIN app.workspace ws ON ws.id = j.workspace_id
         WHERE j.id = $1 AND j.created_by = $2 AND j.state = 'ready' AND j.expires_at > now() AND ${ENTITLED}`,
        [id, userId],
      )
    : null;
  const job = found?.rows[0];
  if (job === undefined) throw new ExportError(404, "export not found");
  return job;
}

/** What an export takes from the person's day: every one asked for in the last 24 hours, less those that failed. */
async function usedToday(db: pg.Pool | pg.ClientBase, userId: string): Promise<{ counted: number; asked: number }> {
  const { rows } = await db.query<{ counted: number; asked: number }>(
    `SELECT count(*) FILTER (WHERE state <> 'failed')::int AS counted, count(*)::int AS asked FROM app.export_job
     WHERE created_by = $1 AND operator IS NULL AND created_at > now() - interval '24 hours'`,
    [userId],
  );
  return rows[0]!;
}

/** How many more exports the person may ask for today. */
export async function exportsLeft(db: pg.Pool | pg.ClientBase, userId: string): Promise<number> {
  const { counted, asked } = await usedToday(db, userId);
  return Math.max(0, Math.min(EXPORTS_A_DAY - counted, MAX_ASKS_A_DAY - asked));
}

/** Asks for an export of the workspace as the person sees it. One at a time each, and a few a day. */
export async function requestExport(pool: pg.Pool, who: { userId: string; workspaceId: string; role: Role }): Promise<ExportJob> {
  const scope = scopeFor(who.role);
  if (scope === null) throw new ExportError(403, "guests can't export");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Two requests at once are counted one after the other.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.export:' || $1))", [who.userId]);
    const open = await client.query("SELECT 1 FROM app.export_job WHERE created_by = $1 AND state IN ('queued', 'running')", [who.userId]);
    if ((open.rowCount ?? 0) > 0) throw new ExportError(409, "you already have an export being made; wait for it, or cancel it");
    if ((await exportsLeft(client, who.userId)) === 0) throw new ExportError(429, `you can make ${EXPORTS_A_DAY} exports a day; try again tomorrow`);
    const id = newExportId();
    await client.query("INSERT INTO app.export_job (id, workspace_id, created_by, scope) VALUES ($1, $2, $3, $4)", [id, who.workspaceId, who.userId, scope]);
    const job = (await loadExport(client, id))!;
    await client.query("COMMIT");
    return job;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Ends a job that hasn't ended: from `from` to `to`, saying why. Whether it was in one of those states. */
export async function endExport(db: pg.Pool | pg.ClientBase, id: string, from: readonly ExportState[], to: "failed" | "cancelled" | "deleted", problem: string | null): Promise<boolean> {
  const ended = await db.query(
    `UPDATE app.export_job SET state = $3, problem = $4, finished_at = coalesce(finished_at, now()), lease_until = NULL WHERE id = $1 AND state = ANY($2)`,
    [id, from, to, problem],
  );
  return ended.rowCount === 1;
}

/** An export as the person's own app shows it. */
export type ExportView = {
  id: string;
  scope: ExportScope;
  state: ExportState;
  problem: string | null;
  done: number;
  total: number | null;
  bytes: number | null;
  createdAt: string;
  expiresAt: string | null;
};
export const exportView = (job: ExportJob): ExportView => ({
  id: job.id,
  scope: job.scope,
  state: job.state,
  problem: job.problem,
  done: job.done,
  total: job.total,
  bytes: job.bytes,
  createdAt: job.createdAt.toISOString(),
  expiresAt: job.expiresAt?.toISOString() ?? null,
});

/** The person's latest exports of a workspace, newest first; those an operator made for them aside. */
export async function recentExports(pool: pg.Pool, userId: string, workspaceId: string): Promise<ExportJob[]> {
  return (await pool.query<ExportJob>(`SELECT ${COLUMNS} FROM app.export_job j WHERE j.created_by = $1 AND j.workspace_id = $2 AND j.operator IS NULL ORDER BY j.created_at DESC, j.id LIMIT 10`, [userId, workspaceId])).rows;
}
