import { normalizeImportPath, openDrop, stripRoot } from "@workspace/import";
import { storedBody } from "@workspace/sync/body";
import { Readable } from "node:stream";
import type pg from "pg";
import { storageQuota } from "../plans/plans.ts";
import { MAX_ATTACHMENT_BYTES } from "../attachments/attachments.ts";
import type { FileStore, Received } from "../attachments/files.ts";
import { mediaTypeOf, storedName } from "../attachments/kind.ts";
import { Malware, recordVerdict, ScannerDown, SCANNING_OFF, TooManyScans, type Scanning } from "../scan/scanning.ts";
import { applyUpload, type Result as OpResult } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import type { Bodies, Replaced } from "./bodies.ts";
import { HIDDEN_ITEMS_SQL, recordKey } from "./earlier.ts";
import { filesOf, transition, type Job, type Result } from "./jobs.ts";
import { bodyHashOf, canonicalJson, planImport, type AttachmentWrite, type Batch, type Guard, type Left, type Plan } from "./plan.ts";
import type { RawFiles } from "./raw.ts";

/**
 * Writing a job (docs/design/m4-import.md, "Jobs" and "What gets written"; decision 0061): each batch of the plan is
 * one upload, applied with the member as the writer through the same checks as their own edits, and in the same
 * transaction the pages' bodies, the attachments they use, the records re-imports will need, and the job's cursor. A
 * batch the member may no longer write stops the job with what was written kept; a cancelled job stops at the next
 * batch; a server that goes down resumes from the cursor, which only a committed batch moves.
 */

export type WriteDeps = {
  pool: pg.Pool;
  raw: RawFiles;
  files: FileStore;
  quotaBytes: number;
  onRowsWritten?: (rows: number) => void;
  /** Called before each batch, so the runner can keep its hold on the job. */
  renew?: () => Promise<void>;
  /** Checked before each batch: true leaves the job where it is, for this server's restart or another server. */
  stopping?: () => boolean;
  /** Replaces re-imported pages' bodies (decision 0063); without it, a changed page is reported as not updated. */
  bodies?: Bodies | null;
  /** Checks each file for malware before it is kept (M7 PR 6c); off when not given. */
  scanning?: Scanning;
  /** Told of each file left out for malware, for the log: never the file's name or bytes. */
  found?: (finding: { workspaceId: string; hash: string; signature: string; jobId: string }) => void;
};

/** How long an import waits for the malware scanner, without a batch written, before it gives up (M7 PR 6c). */
export const SCANNER_WAIT_MS = 60 * 60 * 1000;
export const SCANNER_GAVE_UP = "Files couldn't be checked for malware for an hour, so the import stopped. Run it again.";

/** The job is no longer being written (cancelled, or another server took it over): stop without changing it. */
export class Stopped extends Error {
  override name = "Stopped";
}

/** Some of a batch's operations were refused: nothing of the batch is kept, and the job stops. */
export class Refused extends Error {
  override name = "Refused";
  readonly results: readonly OpResult[];
  constructor(results: readonly OpResult[]) {
    super(`${results.length} operations were refused, the first ${results[0]!.status}${results[0]!.reason ? `: ${results[0]!.reason}` : ""}`);
    this.results = results;
  }
}

/** Why a refused batch stopped the job, in the member's words. */
export function refusalProblem(error: Refused, done: number, total: number): string {
  const lost = error.results.some((r) => r.status === "rejected:not_found" || r.status === "rejected:forbidden");
  const kept = done === 0 ? "Nothing was written." : `${done} of ${total} parts were written and are kept.`;
  return lost ? `You can no longer add pages where this import was going. ${kept}` : `The import stopped: ${error.message}. ${kept}`;
}

type Source = { read(limit: number): Promise<Uint8Array> };

/** The upload's files by the path the importer gave them, so an attachment's bytes can be read where they are. */
async function sourcesOf(pool: pg.Pool, raw: RawFiles, jobId: string): Promise<Map<string, Source>> {
  const files = await filesOf(pool, jobId);
  const opened = await openDrop(files.map((f) => ({ path: f.path, file: raw.blob(jobId, f.path, f.size) })));
  const roots = stripRoot(opened.files.map((f) => f.path));
  const out = new Map<string, Source>();
  opened.files.forEach((file, i) => {
    const normal = normalizeImportPath(roots[i]!);
    if (normal.ok && !out.has(normal.path)) out.set(normal.path, file);
  });
  return out;
}

type Prepared = { write: AttachmentWrite; received: Received | null; problem: string | null; scan: { engine: string | null; at: Date } | null };

/**
 * Reads a batch's files and checks each for malware. A file with malware is left out, as other files that can't be
 * kept are. If the scanner can't check files, every file read so far is discarded and ScannerDown is thrown, so the
 * batch is tried again later, whole.
 */
async function prepare(deps: WriteDeps, job: Job, sources: ReadonlyMap<string, Source>, writes: readonly AttachmentWrite[]): Promise<Prepared[]> {
  const { files, scanning = SCANNING_OFF } = deps;
  const out = await read(files, sources, writes);
  try {
    for (const p of out) {
      if (p.received === null) continue;
      const received = p.received;
      const at = new Date();
      try {
        const checked = await scanning.check(() => files.readReceived(received), `import:${job.id}`);
        p.scan = checked === null ? null : { engine: checked.engine, at };
      } catch (error) {
        if (!(error instanceof Malware)) throw error;
        deps.found?.({ workspaceId: job.workspaceId, hash: received.hash, signature: error.signature, jobId: job.id });
        await files.discard(received);
        p.received = null;
        p.problem = error.message;
      }
    }
  } catch (error) {
    for (const p of out) if (p.received !== null) await files.discard(p.received);
    throw error instanceof TooManyScans ? new ScannerDown(error.message) : error;
  }
  return out;
}

async function read(files: FileStore, sources: ReadonlyMap<string, Source>, writes: readonly AttachmentWrite[]): Promise<Prepared[]> {
  const out: Prepared[] = [];
  for (const write of writes) {
    const source = sources.get(write.path);
    if (source === undefined) {
      out.push({ write, received: null, problem: "it wasn't in the upload", scan: null });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await source.read(MAX_ATTACHMENT_BYTES);
    } catch {
      out.push({ write, received: null, problem: `it's larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB, or couldn't be read`, scan: null });
      continue;
    }
    out.push({ write, received: await files.receive(Readable.from([Buffer.from(bytes)]), MAX_ATTACHMENT_BYTES), problem: null, scan: null });
  }
  return out;
}

/** A page whose body the gate refuses still gets one, saying so, and the result lists it. */
function bodyFor(doc: unknown): { bytes: Uint8Array; doc: unknown; problem: string | null } {
  try {
    return { bytes: storedBody(doc), doc, problem: null };
  } catch (error) {
    const fallback = { type: "doc", content: [{ type: "paragraph", attrs: { id: "import-failed" }, content: [{ type: "text", text: "This page couldn't be imported as it was written." }] }] };
    return { bytes: storedBody(fallback), doc: fallback, problem: (error as Error).message };
  }
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/**
 * The batch's operations, less those the workspace changed since (decision 0063): a title whose page's body wasn't
 * replaced, and each cell a member changed since the import wrote it, or in a row since trashed or deleted. Reports
 * what it leaves out. Read just before the batch is written: a change made in the moment between is the one race.
 */
async function guarded(pool: pg.Pool, batch: Batch, outcomes: ReadonlyMap<string, Replaced>, left: Left[]): Promise<{ ops: Op[]; patched: number }> {
  const byOp = new Map<string, Guard>(batch.guards.map((g) => [g.opId, g]));
  const rowIds = batch.guards.flatMap((g) => (g.kind === "cells" ? [g.rowId] : []));
  const rows =
    rowIds.length === 0
      ? new Map<string, { cells: Record<string, unknown>; trashed: boolean }>()
      : new Map(
          (
            await pool.query<{ id: string; cells: Record<string, unknown>; trashed: boolean }>(
              "SELECT v.id, v.cells, p.trashed_at IS NOT NULL AS trashed FROM app.row_values v JOIN app.page p ON p.id = v.id WHERE v.id = ANY($1)",
              [rowIds],
            )
          ).rows.map((r) => [r.id, r]),
        );
  const ops: Op[] = [];
  let patched = 0;
  for (const op of batch.ops) {
    const guard = byOp.get(op.opId);
    if (guard === undefined) {
      ops.push(op);
    } else if (guard.kind === "replaced") {
      const outcome = outcomes.get(guard.pageId)?.outcome;
      if (outcome === "replaced" || outcome === "same") ops.push(op);
    } else {
      const now = rows.get(guard.rowId);
      if (now === undefined || now.trashed) {
        left.push({ path: guard.path, what: "database", why: `the row ${guard.label} was ${now === undefined ? "deleted" : "moved to the trash"} in the workspace; it's left as it is` });
        continue;
      }
      const props = (op.props ?? []).filter((p) => {
        if (same(now.cells[p], guard.written[p])) return true;
        left.push({ path: guard.path, what: "database", why: `${guard.names[p] ?? "a cell"} of ${guard.label} was changed here and in the export; it's kept as it is here` });
        return false;
      });
      if (props.length === 0) continue;
      const cells = op.data["cells"] as Record<string, unknown>;
      const data = { cells: Object.fromEntries(props.map((p) => [p, cells[p] ?? null])) };
      const base = { op: op.op, table: op.table, id: op.id, data, props };
      ops.push({ ...op, data, props, hash: hashOp(base) });
      patched++;
    }
  }
  return { ops, patched };
}

/** Replaces each changed page's body that wasn't edited since, through the sync service. */
async function replaceBodies(deps: WriteDeps, actor: string, batch: Batch, left: Left[]): Promise<Map<string, Replaced>> {
  const outcomes = new Map<string, Replaced>();
  for (const r of batch.replaces) {
    const outcome: Replaced =
      deps.bodies === undefined || deps.bodies === null
        ? { outcome: "refused", reason: "the page service isn't set up for imports" }
        : await deps.bodies.replace({ pageId: r.pageId, userId: actor, expected: r.expected, doc: r.doc, hash: r.hash });
    outcomes.set(r.pageId, outcome);
    if (outcome.outcome === "edited") left.push({ path: r.path, what: "page", why: "it was changed here and in the export; it's left as it is" });
    if (outcome.outcome === "refused") left.push({ path: r.path, what: "page", why: `it couldn't be updated: ${outcome.reason}` });
  }
  return outcomes;
}


/** Writes one batch, as `index` of the plan; throws Stopped or Refused, or whatever went wrong. */
async function writeBatch(deps: WriteDeps, job: Job, plan: Plan, index: number, sources: () => Promise<ReadonlyMap<string, Source>>): Promise<void> {
  const { pool, files, quotaBytes } = deps;
  const batch: Batch = plan.batches[index]!;
  const actor = job.createdBy;
  // The key the records are kept under, from the section the pages were planned into (earlier.ts, recordKey).
  const key = recordKey(job.sourceKey, job.choices!.destination.scope, actor);
  if (actor === null) throw new Refused([{ opId: "account", status: "rejected:not_found", reason: "the account that started the import is gone" }]);
  // The batch's files first (M7 PR 6c): while the scanner can't check them, the batch waits before it asks apps/sync
  // for anything.
  const prepared = batch.attachments.length === 0 ? [] : await prepare(deps, job, await sources(), batch.attachments);
  // Before the batch's transaction: the bodies re-imported pages get, and the cells a member changed meanwhile.
  const left: Left[] = [];
  let outcomes: Awaited<ReturnType<typeof replaceBodies>>;
  let guardedOps: Awaited<ReturnType<typeof guarded>>;
  try {
    outcomes = await replaceBodies(deps, actor, batch, left);
    guardedOps = await guarded(pool, batch, outcomes, left);
  } catch (error) {
    for (const p of prepared) if (p.received !== null) await files.discard(p.received);
    throw error;
  }
  const { ops, patched } = guardedOps;
  const replaced = [...outcomes.values()].filter((o) => o.outcome === "replaced").length;
  const kept = new Set<Prepared>();
  const now = Date.now();
  const record = async (db: pg.ClientBase, results: readonly OpResult[]) => {
    const current = await db.query<{ state: string; cursor: number; result: Result | null }>("SELECT state, cursor, result FROM app.import_job WHERE id = $1 FOR UPDATE", [job.id]);
    const row = current.rows[0];
    if (row === undefined || row.state !== "writing" || row.cursor !== index) throw new Stopped();
    const refused = results.filter((r) => r.status !== "applied" && r.status !== "duplicate");
    if (refused.length > 0) throw new Refused(refused);
    const applied = new Set(results.filter((r) => r.status === "applied").map((r) => r.opId));
    const bodyHashes = new Map<string, string>();
    for (const body of batch.bodies) {
      if (!applied.has(`page.${body.pageId}`)) continue;
      const written = bodyFor(body.doc);
      if (written.problem !== null) {
        const item = batch.items.find((i) => i.pageId === body.pageId);
        left.push({ path: item?.path ?? body.pageId, what: "page", why: `its content broke a rule (${written.problem}); the page says so instead` });
        bodyHashes.set(body.pageId, bodyHashOf(written.doc));
      }
      await db.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT (page_id) DO NOTHING", [body.pageId, written.bytes]);
    }
    for (const r of batch.replaces) {
      const outcome = outcomes.get(r.pageId)?.outcome;
      if (outcome === "replaced" || outcome === "same") bodyHashes.set(r.pageId, r.hash);
    }
    if (prepared.length > 0) {
      // As an upload does: the quota checked under the workspace's lock, each distinct file counted once.
      await db.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [job.workspaceId]);
      const stored = await db.query<{ bytes: string }>("SELECT app.workspace_attachment_bytes($1) + app.workspace_import_bytes($1, $2) AS bytes", [job.workspaceId, job.id]);
      let bytes = Number(stored.rows[0]!.bytes);
      // The plan's quota (M7 PR 1); `quotaBytes` is Free's, as the server is set up.
      const quota = await storageQuota(db, job.workspaceId, quotaBytes);
      for (const p of prepared) {
        if (p.received === null) {
          left.push({ path: p.write.path, what: "attachment", why: p.problem! });
          continue;
        }
        const known = await db.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 LIMIT 1", [job.workspaceId, p.received.hash]);
        if (known.rows.length === 0 && bytes + p.received.size > quota) {
          left.push({ path: p.write.path, what: "attachment", why: "the workspace's storage is full" });
          continue;
        }
        if (known.rows.length === 0) bytes += p.received.size;
        await files.keep(p.received, job.workspaceId);
        kept.add(p);
        if (p.scan !== null) await recordVerdict(db, job.workspaceId, p.received.hash, { kind: "clean" }, p.scan.engine, p.scan.at);
        await db.query(
          `INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [p.write.id, job.workspaceId, p.write.pageId, p.received.hash, p.received.size, mediaTypeOf(p.received.head), storedName(p.write.name, mediaTypeOf(p.received.head)), actor],
        );
      }
    }
    // Someone else's Private import under the same key keeps its records: this import neither reads nor replaces them.
    const paths = [...new Set([...batch.items.map((i) => i.path), ...batch.rowRecords.map((r) => r.path)])];
    const hidden = new Set(paths.length === 0 ? [] : (await db.query<{ path: string }>(HIDDEN_ITEMS_SQL, [job.workspaceId, key, paths, actor])).rows.map((r) => r.path));
    // The records the next re-import reads. A page left as it was (edited here, or not reachable) keeps its record as
    // it was, so the next re-import finds it changed and edited again, and offers to import it beside again.
    for (const item of batch.items) {
      const outcome = outcomes.get(item.pageId)?.outcome;
      if (outcome === "edited" || outcome === "refused" || hidden.has(item.path)) continue;
      await db.query(
        `INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, source_hash, output_hash, body_hash, columns) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (workspace_id, source_key, path) DO UPDATE SET kind = EXCLUDED.kind, page_id = EXCLUDED.page_id, job_id = EXCLUDED.job_id, source_hash = EXCLUDED.source_hash,
           output_hash = EXCLUDED.output_hash, body_hash = EXCLUDED.body_hash, columns = EXCLUDED.columns`,
        [job.workspaceId, key, item.path, item.kind, item.pageId, job.id, item.sourceHash, item.outputHash, bodyHashes.get(item.pageId) ?? item.bodyHash, item.columns ?? null],
      );
    }
    for (const r of batch.rowRecords) {
      if (hidden.has(r.path)) continue;
      await db.query(
        `INSERT INTO app.import_row (workspace_id, source_key, path, page_id, position, title, cells) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (page_id) DO UPDATE SET path = EXCLUDED.path, position = EXCLUDED.position, title = EXCLUDED.title, cells = EXCLUDED.cells`,
        [job.workspaceId, key, r.path, r.pageId, r.position, r.title, JSON.stringify(r.cells)],
      );
    }
    const before = row.result;
    const result: Result = {
      counts: before?.counts ?? plan.counts,
      left: [...(before?.left ?? []), ...left],
      updated: { pages: (before?.updated?.pages ?? 0) + replaced, rows: (before?.updated?.rows ?? 0) + patched },
    };
    await db.query("UPDATE app.import_job SET cursor = cursor + 1, result = $2, updated_at = now(), scanner_waiting_since = NULL WHERE id = $1", [job.id, result]);
  };
  try {
    if (ops.length === 0) {
      // Nothing for the upload (every change of the batch was left out): the records and the cursor still move.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await record(client, []);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      return;
    }
    const applied = await applyUpload(pool, actor, { installId: `import.${job.id}`, ops: ops.map((op) => ({ ...op, createdAt: now })) }, { now, within: record });
    if (applied.rowWrites > 0) deps.onRowsWritten?.(applied.rowWrites);
  } finally {
    // Files received but not kept (refused, over quota, or rolled back) go now; one kept and then rolled back is left
    // for the sweep, which removes files no attachment names.
    for (const p of prepared) if (p.received !== null && !kept.has(p)) await files.discard(p.received);
  }
}

/** Writes a job from its cursor to the end, and finishes it. */
export async function writeJob(deps: WriteDeps, job: Job): Promise<void> {
  const { pool, raw } = deps;
  const plan = planImport(job.id, await raw.loadBundle(job.id), job.choices!, await raw.loadEarlier(job.id));
  let opened: Promise<ReadonlyMap<string, Source>> | null = null;
  const sources = () => (opened ??= sourcesOf(pool, raw, job.id));
  for (let index = job.cursor; index < plan.batches.length; index++) {
    if (deps.stopping?.() === true) return;
    await deps.renew?.();
    try {
      await writeBatch(deps, job, plan, index, sources);
    } catch (error) {
      if (error instanceof Stopped) return;
      if (error instanceof ScannerDown) {
        // Left where it is: its lease lapses and the job is taken up again from its cursor, unless it has waited for
        // the scanner an hour since its last batch, when it stops with what was written kept. The hour counts from
        // the first wait, not the last batch, so a job that sat in the queue isn't given up at once.
        const stale = await pool.query<{ stale: boolean }>(
          `UPDATE app.import_job SET scanner_waiting_since = coalesce(scanner_waiting_since, now()) WHERE id = $1
           RETURNING scanner_waiting_since < now() - make_interval(secs => $2) AS stale`,
          [job.id, SCANNER_WAIT_MS / 1000],
        );
        if (stale.rows[0]?.stale === true) await transition(pool, job.id, ["writing"], "failed", { problem: SCANNER_GAVE_UP });
        return;
      }
      if (error instanceof Refused) {
        await transition(pool, job.id, ["writing"], "failed", { problem: refusalProblem(error, index, plan.batches.length) });
        return;
      }
      throw error;
    }
  }
  const done = await pool.query<{ result: Result | null }>("SELECT result FROM app.import_job WHERE id = $1", [job.id]);
  const during = done.rows[0]?.result?.left ?? [];
  // Attachments the batches couldn't store aren't counted as imported.
  const counts = { ...plan.counts, attachments: plan.counts.attachments - during.filter((l) => l.what === "attachment").length };
  const updated = done.rows[0]?.result?.updated ?? { pages: 0, rows: 0 };
  await transition(pool, job.id, ["writing"], "done", { result: { counts, left: [...plan.left, ...during], top: plan.top, updated, unchanged: plan.changes.unchanged } });
}
