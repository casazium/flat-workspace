import { anchorsAt } from "@workspace/editor";
import { normalizeImportPath, openDrop, OURS_LIMITS, stripRoot } from "@workspace/import";
import { storedBody } from "@workspace/sync/body";
import { Readable } from "node:stream";
import * as Y from "yjs";
import type pg from "pg";
import { storageQuota } from "../plans/plans.ts";
import { MAX_ATTACHMENT_BYTES } from "../attachments/attachments.ts";
import type { FileStore, Received } from "../attachments/files.ts";
import { mediaTypeOf, storedName } from "../attachments/kind.ts";
import { Malware, recordVerdict, ScannerDown, SCANNING_OFF, TooManyScans, type Scanning } from "../scan/scanning.ts";
import { applyUpload, type Result as OpResult } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { lockWorkspaces } from "../upload/store.ts";
import { afterImport, movedBy, namedIn, renamed, type After, type Moved } from "./after.ts";
import { recordMade } from "./back.ts";
import type { Bodies, Replaced } from "./bodies.ts";
import { HIDDEN_ITEMS_SQL, recordKey } from "./earlier.ts";
import { filesOf, transition, type Job, type Result } from "./jobs.ts";
import { cutUnits, planExport } from "./ours.ts";
import { bodyHashOf, canonicalJson, planImport, TITLE_KEPT, type AttachmentWrite, type Batch, type Guard, type Left, type Plan, type ThreadWrite } from "./plan.ts";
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
  log?: (message: string, error?: unknown) => void;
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
async function sourcesOf(pool: pg.Pool, raw: RawFiles, { id: jobId, preview }: Job): Promise<Map<string, Source>> {
  const files = await filesOf(pool, jobId);
  const opened = await openDrop(files.map((f) => ({ path: f.path, file: raw.blob(jobId, f.path, f.size) })), preview?.export === undefined ? undefined : OURS_LIMITS.entries);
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

/** The longest quote and block id a thread keeps (upload/comments.ts). */
const MAX_QUOTE = 500;
const MAX_BLOCK_ID = 64;

const opOf = (kind: "PUT" | "PATCH", table: "comment_thread" | "comment", id: string, data: Record<string, unknown>, opId: string): Op => {
  const base = { op: kind, table, id, data };
  return { ...base, opId, createdAt: 0, hash: hashOp(base) };
};

/**
 * An export's comment threads as operations (decision 0119): each range's anchors encoded against the body this batch
 * stores, so they name its items; a range that no longer fits its block is kept on the block as a whole. A resolved
 * thread is made open, its replies written, and then resolved, as a new thread must be.
 */
export function threadOps(threads: readonly ThreadWrite[], bodies: ReadonlyMap<string, Uint8Array>, left: Left[]): Op[] {
  const ops: Op[] = [];
  const docs = new Map<string, Y.Doc>();
  const docOf = (pageId: string): Y.Doc | null => {
    const bytes = bodies.get(pageId);
    if (bytes === undefined) return null;
    let doc = docs.get(pageId);
    if (doc === undefined) {
      doc = new Y.Doc();
      Y.applyUpdate(doc, bytes);
      docs.set(pageId, doc);
    }
    return doc;
  };
  for (const t of threads) {
    if (t.blockId.length > MAX_BLOCK_ID) {
      left.push({ path: t.title, what: "page", why: "a comment thread on a block whose id is too long to keep" });
      continue;
    }
    const doc = t.start === null || t.end === null ? null : docOf(t.pageId);
    const anchor = doc === null ? null : anchorsAt(doc, [{ blockId: t.blockId, start: t.start!, end: t.end! }])[0]!;
    const quote = cutUnits(t.quote, MAX_QUOTE);
    ops.push(opOf("PUT", "comment_thread", t.id, { page_id: t.pageId, block_id: t.blockId, anchor_start: anchor?.start ?? null, anchor_end: anchor?.end ?? null, quote }, `thread.${t.id}`));
    for (const c of t.comments) ops.push(opOf("PUT", "comment", c.id, { thread_id: t.id, body: c.body }, `comment.${c.id}`));
    if (t.resolvedAt !== null) ops.push(opOf("PATCH", "comment_thread", t.id, { resolved_at: t.resolvedAt }, `resolve.${t.id}`));
  }
  for (const doc of docs.values()) doc.destroy();
  return ops;
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/**
 * The batch's operations, less those the workspace changed since (decision 0063): a title whose page's body wasn't
 * replaced or whose name changed, and each cell a member changed since the import wrote it, or in a row since trashed or deleted. Reports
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
  const pageIds = batch.guards.flatMap((g) => (g.kind === "replaced" ? [g.pageId] : []));
  const titles = new Map(pageIds.length === 0 ? [] : (await pool.query<{ id: string; title: string }>("SELECT id, title FROM app.page WHERE id = ANY($1)", [pageIds])).rows.map((r) => [r.id, r.title]));
  const ops: Op[] = [];
  let patched = 0;
  for (const op of batch.ops) {
    const guard = byOp.get(op.opId);
    if (guard === undefined) {
      ops.push(op);
    } else if (guard.kind === "replaced") {
      const outcome = outcomes.get(guard.pageId)?.outcome;
      if (outcome !== "replaced" && outcome !== "same") continue;
      // Renamed since this was planned, unless to the very name the export has.
      const now = titles.get(guard.pageId);
      if (now === guard.from || now === op.data["title"]) ops.push(op);
      else left.push({ path: guard.path, what: "page", why: TITLE_KEPT });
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
    if (r.titleKept && (outcome.outcome === "replaced" || outcome.outcome === "same")) left.push({ path: r.path, what: "page", why: TITLE_KEPT });
    if (outcome.outcome === "edited") left.push({ path: r.path, what: "page", why: "it was changed here and in the export; it's left as it is", asItWas: true });
    if (outcome.outcome === "refused") left.push({ path: r.path, what: "page", why: `it couldn't be updated: ${outcome.reason}`, asItWas: true });
  }
  return outcomes;
}

/**
 * The job, if it is still writing this batch: cancelled, or taken up by another server, throws Stopped. Holds the
 * workspace's access lock, then the job: deleting a page for good holds that lock while it takes the page, then the
 * jobs importing into it, and a job's files need their pages.
 */
async function stillWriting(db: pg.ClientBase, job: Job, index: number): Promise<{ result: Result | null }> {
  await lockWorkspaces(db, [job.workspaceId]);
  const { rows } = await db.query<{ state: string; cursor: number; result: Result | null }>("SELECT state, cursor, result FROM app.import_job WHERE id = $1 FOR UPDATE", [job.id]);
  const row = rows[0];
  if (row === undefined || row.state !== "writing" || row.cursor !== index) throw new Stopped();
  return row;
}

/** Records files read and checked, within the plan's storage: `kept` gains those stored, `left` says why others weren't. */
async function recordFiles({ files, quotaBytes }: WriteDeps, db: pg.ClientBase, job: Job, actor: string, prepared: readonly Prepared[], kept: Set<Prepared>, left: Left[]): Promise<void> {
  if (prepared.length === 0) return;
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
    const known = await db.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 AND after_page IS DISTINCT FROM 'alone' LIMIT 1", [job.workspaceId, p.received.hash]);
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

export async function inTransaction<T>(pool: pg.Pool, work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const done = await work(client);
    await client.query("COMMIT");
    return done;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Writes one batch, as `index` of the plan; throws Stopped or Refused, or whatever went wrong. */
async function writeBatch(deps: WriteDeps, job: Job, plan: Plan, moved: Moved, index: number, sources: () => Promise<ReadonlyMap<string, Source>>): Promise<void> {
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
  const kept = new Set<Prepared>();
  const replacing = new Set(batch.replaces.map((r) => r.pageId));
  let outcomes: Awaited<ReturnType<typeof replaceBodies>>;
  let guardedOps: Awaited<ReturnType<typeof guarded>>;
  const makes = new Set(batch.ops.filter((o) => o.op === "PUT" && o.table === "page").map((o) => o.id));
  try {
    // Said before anything is changed, as a replaced body isn't undone with the batch: such an import can't be taken back.
    if (batch.items.some((i) => !makes.has(i.pageId))) await pool.query("UPDATE app.import_job SET changed_earlier = true WHERE id = $1", [job.id]);
    // A re-imported page's files before its new body: readers see the body at once, and an import cancelled or stopped
    // after it must not leave a page naming files that were never recorded, with its old ones on no page. Files
    // recorded for a body that is then refused are on no page, and go as removed files do (decision 0151).
    const first = prepared.filter((p) => replacing.has(p.write.pageId));
    if (first.length > 0) {
      await inTransaction(pool, async (db) => {
        await stillWriting(db, job, index);
        await recordFiles(deps, db, job, actor, first, kept, left);
      });
    }
    outcomes = await replaceBodies(deps, actor, batch, left);
    guardedOps = await guarded(pool, batch, outcomes, left);
  } catch (error) {
    for (const p of prepared) if (p.received !== null && !kept.has(p)) await files.discard(p.received);
    throw error;
  }
  const { patched } = guardedOps;
  // Bodies are made before the upload: an export's threads are anchored in them (decision 0119).
  const written = new Map(batch.bodies.map((b) => [b.pageId, bodyFor(b.doc)]));
  // A page's threads may come in a later batch than the page: their body is the one an earlier batch stored.
  const bodies = new Map([...written].map(([id, w]) => [id, w.bytes]));
  const earlier = [...new Set((batch.threads ?? []).map((t) => t.pageId))].filter((id) => !bodies.has(id));
  if (earlier.length > 0) {
    const stored = await pool.query<{ page_id: string; snapshot: Uint8Array }>("SELECT page_id, snapshot FROM page_bodies.page_body WHERE page_id = ANY($1)", [earlier]);
    for (const row of stored.rows) bodies.set(row.page_id, row.snapshot);
  }
  const ops = [...guardedOps.ops, ...threadOps(batch.threads ?? [], bodies, left)];
  const replaced = [...outcomes.values()].filter((o) => o.outcome === "replaced").length;
  const now = Date.now();
  const record = async (db: pg.ClientBase, results: readonly OpResult[]) => {
    const row = await stillWriting(db, job, index);
    const refused = results.filter((r) => r.status !== "applied" && r.status !== "duplicate");
    if (refused.length > 0) throw new Refused(refused);
    const applied = new Set(results.filter((r) => r.status === "applied").map((r) => r.opId));
    const off = (batch.disabled ?? []).filter((id) => applied.has(`formula.${id}`));
    if (off.length > 0) await db.query("UPDATE app.formula_definition SET disabled = true WHERE id = ANY($1) AND workspace_id = $2", [off, job.workspaceId]);
    const bodyHashes = new Map<string, string>();
    for (const body of batch.bodies) {
      if (!applied.has(`page.${body.pageId}`)) continue;
      const made = written.get(body.pageId)!;
      if (made.problem !== null) {
        const item = batch.items.find((i) => i.pageId === body.pageId);
        left.push({ path: item?.path ?? body.pageId, what: "page", why: `its content broke a rule (${made.problem}); the page says so instead` });
        bodyHashes.set(body.pageId, bodyHashOf(made.doc));
      }
      await db.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT (page_id) DO NOTHING", [body.pageId, made.bytes]);
    }
    for (const r of batch.replaces) {
      const outcome = outcomes.get(r.pageId)?.outcome;
      if (outcome === "replaced" || outcome === "same") bodyHashes.set(r.pageId, r.hash);
    }
    await recordFiles(deps, db, job, actor, prepared.filter((p) => !replacing.has(p.write.pageId)), kept, left);
    // Someone else's Private import under the same key keeps its records: this import neither reads nor replaces them.
    const paths = [...new Set([...batch.items.map((i) => i.path), ...batch.rowRecords.map((r) => r.path)])];
    const hidden = new Set(paths.length === 0 ? [] : (await db.query<{ path: string }>(HIDDEN_ITEMS_SQL, [job.workspaceId, key, paths, actor])).rows.map((r) => r.path));
    // The records the next re-import reads. A page left as it was (edited here, or not reachable) keeps its record as
    // it was, so the next re-import finds it changed and edited again, and offers to import it beside again.
    const items = batch.items.filter((i) => !hidden.has(i.path));
    if (items.length > 0) {
      // What was at a path was taken back and is made anew (decision 0154): its rows aren't the new page's.
      await db.query(
        `DELETE FROM app.import_row r USING unnest($3::text[], $4::text[]) AS t(path, page_id), app.import_item i
         WHERE i.workspace_id = $1 AND i.source_key = $2 AND i.path = t.path AND i.page_id <> t.page_id AND r.workspace_id = $1 AND r.source_key = $2 AND r.path = t.path`,
        [job.workspaceId, key, items.map((i) => i.path), items.map((i) => i.pageId)],
      );
    }
    for (const item of batch.items) {
      const outcome = outcomes.get(item.pageId)?.outcome;
      if (outcome === "edited" || outcome === "refused" || hidden.has(item.path)) continue;
      await db.query(
        `INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, source_hash, output_hash, body_hash, columns, title) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (workspace_id, source_key, path) DO UPDATE SET kind = EXCLUDED.kind, page_id = EXCLUDED.page_id, job_id = EXCLUDED.job_id, source_hash = EXCLUDED.source_hash,
           output_hash = EXCLUDED.output_hash, body_hash = EXCLUDED.body_hash, columns = EXCLUDED.columns, title = EXCLUDED.title, taken_back_at = NULL, created_at = now()`,
        [job.workspaceId, key, item.path, item.kind, item.pageId, job.id, item.sourceHash, item.outputHash, bodyHashes.get(item.pageId) ?? item.bodyHash, item.columns ?? null, item.title ?? null],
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
    // Our own export isn't offered for taking back, and keeps no record of what it made.
    if (job.preview?.export === undefined) {
      const hashes = new Map(batch.bodies.map((b) => [b.pageId, bodyHashes.get(b.pageId) ?? b.hash]));
      await recordMade(db, job.id, [...makes].filter((id) => applied.has(`page.${id}`)), hashes);
    }
    const before = row.result;
    const result: Result = {
      counts: before?.counts ?? plan.counts,
      left: [...(before?.left ?? []), ...left],
      updated: { pages: (before?.updated?.pages ?? 0) + replaced, rows: (before?.updated?.rows ?? 0) + patched },
      moved,
    };
    await db.query("UPDATE app.import_job SET cursor = cursor + 1, recorded = recorded + 1, result = $2, updated_at = now(), scanner_waiting_since = NULL WHERE id = $1", [job.id, result]);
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
    const applied = await applyUpload(pool, actor, { installId: `import.${job.id}`, ops: ops.map((op) => ({ ...op, createdAt: now })) }, { now, within: record, quiet: true });
    if (applied.rowWrites > 0) deps.onRowsWritten?.(applied.rowWrites);
  } finally {
    // Files received but not kept (refused, over quota, or rolled back) go now; one kept and then rolled back is left
    // for the sweep, which removes files no attachment names.
    for (const p of prepared) if (p.received !== null && !kept.has(p)) await files.discard(p.received);
  }
}

/** What a job writes: an export's plan (decision 0119), or another format's. */
export async function planOf(raw: RawFiles, job: Job): Promise<Plan> {
  if (job.preview?.export !== undefined) return planExport(job.id, await raw.loadExport(job.id), job.choices!);
  return planImport(job.id, await raw.loadBundle(job.id), job.choices!, await raw.loadEarlier(job.id));
}

/** Writes a job from its cursor to the end, and finishes it. */
export async function writeJob(deps: WriteDeps, job: Job): Promise<void> {
  const { pool, raw } = deps;
  const plan = await planOf(raw, job);
  const moved = movedBy(plan.batches);
  let opened: Promise<ReadonlyMap<string, Source>> | null = null;
  const sources = () => (opened ??= sourcesOf(pool, raw, job));
  for (let index = job.cursor; index < plan.batches.length; index++) {
    if (deps.stopping?.() === true) return;
    await deps.renew?.();
    try {
      await writeBatch(deps, job, plan, moved[index]!, index, sources);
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
  // Read again rather than held since the plan was made: a large export's pages needn't be in memory twice meanwhile.
  // What to look at afterwards is a help, not the import: without it, everything written still counts as done.
  const lost = (error: unknown) => (deps.log?.(`imports: job ${job.id} is done, without what to look at`, error), null);
  const bundle = plan.places === undefined ? null : await raw.loadBundle(job.id).catch(lost);
  await inTransaction(pool, async (db) => {
    // Under the lock a deletion for good takes: it finds the result written, or has gone before the names are read.
    await lockWorkspaces(db, [job.workspaceId]);
    const done = await db.query<{ result: Result | null }>("SELECT result FROM app.import_job WHERE id = $1 FOR UPDATE", [job.id]);
    const during = done.rows[0]?.result?.left ?? [];
    // Attachments the batches couldn't store aren't counted as imported.
    const counts = { ...plan.counts, attachments: plan.counts.attachments - during.filter((l) => l.what === "attachment").length };
    const updated = done.rows[0]?.result?.updated ?? { pages: 0, rows: 0 };
    // What it made is named as it is now: a page renamed here kept its name, and one deleted for good isn't named.
    const kept = new Set(during.filter((l) => l.asItWas === true).map((l) => l.path));
    let after: Partial<After> = {};
    try {
      if (bundle !== null) after = afterImport(bundle, plan.places!, kept);
    } catch (error) {
      lost(error);
    }
    const result: Result = { counts, left: [...plan.left, ...during], top: plan.top, updated, unchanged: plan.changes.unchanged, ...after };
    const names = new Map((await db.query<{ id: string; title: string }>("SELECT id, title FROM app.page WHERE id = ANY($1)", [namedIn(result)])).rows.map((r) => [r.id, r.title]));
    await transition(db, job.id, ["writing"], "done", { result: renamed(result, names) });
  });
}
