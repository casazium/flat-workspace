import { normalizeImportPath, openDrop, stripRoot } from "@workspace/import";
import { storedBody } from "@workspace/sync/body";
import { Readable } from "node:stream";
import type pg from "pg";
import { MAX_ATTACHMENT_BYTES } from "../attachments/attachments.ts";
import type { FileStore, Received } from "../attachments/files.ts";
import { mediaTypeOf, safeName } from "../attachments/kind.ts";
import { applyUpload, type Result as OpResult } from "../upload/apply.ts";
import { filesOf, transition, type Job, type Result } from "./jobs.ts";
import { canonicalJson, planImport, type AttachmentWrite, type Batch, type Left, type Plan } from "./plan.ts";
import type { RawFiles } from "./raw.ts";
import { createHash } from "node:crypto";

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
};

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

type Prepared = { write: AttachmentWrite; received: Received | null; problem: string | null };

async function prepare(files: FileStore, sources: ReadonlyMap<string, Source>, writes: readonly AttachmentWrite[]): Promise<Prepared[]> {
  const out: Prepared[] = [];
  for (const write of writes) {
    const source = sources.get(write.path);
    if (source === undefined) {
      out.push({ write, received: null, problem: "it wasn't in the upload" });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await source.read(MAX_ATTACHMENT_BYTES);
    } catch {
      out.push({ write, received: null, problem: `it's larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB, or couldn't be read` });
      continue;
    }
    out.push({ write, received: await files.receive(Readable.from([Buffer.from(bytes)]), MAX_ATTACHMENT_BYTES), problem: null });
  }
  return out;
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A page whose body the gate refuses still gets one, saying so, and the result lists it. */
function bodyFor(doc: unknown): { bytes: Uint8Array; doc: unknown; problem: string | null } {
  try {
    return { bytes: storedBody(doc), doc, problem: null };
  } catch (error) {
    const fallback = { type: "doc", content: [{ type: "paragraph", attrs: { id: "import-failed" }, content: [{ type: "text", text: "This page couldn't be imported as it was written." }] }] };
    return { bytes: storedBody(fallback), doc: fallback, problem: (error as Error).message };
  }
}

/** Writes one batch, as `index` of the plan; throws Stopped or Refused, or whatever went wrong. */
async function writeBatch(deps: WriteDeps, job: Job, plan: Plan, index: number, sources: () => Promise<ReadonlyMap<string, Source>>): Promise<void> {
  const { pool, files, quotaBytes } = deps;
  const batch: Batch = plan.batches[index]!;
  const actor = job.createdBy;
  if (actor === null) throw new Refused([{ opId: "account", status: "rejected:not_found", reason: "the account that started the import is gone" }]);
  const prepared = batch.attachments.length === 0 ? [] : await prepare(files, await sources(), batch.attachments);
  const kept = new Set<Prepared>();
  const now = Date.now();
  try {
    const applied = await applyUpload(
      pool,
      actor,
      { installId: `import.${job.id}`, ops: batch.ops.map((op) => ({ ...op, createdAt: now })) },
      {
        now,
        within: async (db, results) => {
          const current = await db.query<{ state: string; cursor: number; result: Result | null }>("SELECT state, cursor, result FROM app.import_job WHERE id = $1 FOR UPDATE", [job.id]);
          const row = current.rows[0];
          if (row === undefined || row.state !== "writing" || row.cursor !== index) throw new Stopped();
          const refused = results.filter((r) => r.status !== "applied" && r.status !== "duplicate");
          if (refused.length > 0) throw new Refused(refused);
          const applied = new Set(results.filter((r) => r.status === "applied").map((r) => r.opId));
          const left: Left[] = [];
          const bodyHashes = new Map<string, string>();
          for (const body of batch.bodies) {
            if (!applied.has(`page.${body.pageId}`)) continue;
            const written = bodyFor(body.doc);
            if (written.problem !== null) {
              const item = batch.items.find((i) => i.pageId === body.pageId)!;
              left.push({ path: item.path, what: "page", why: `its content broke a rule (${written.problem}); the page says so instead` });
              bodyHashes.set(body.pageId, sha256(canonicalJson(written.doc)));
            }
            await db.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT (page_id) DO NOTHING", [body.pageId, written.bytes]);
          }
          if (prepared.length > 0) {
            // As an upload does: the quota checked under the workspace's lock, each distinct file counted once.
            await db.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [job.workspaceId]);
            const stored = await db.query<{ bytes: string }>("SELECT app.workspace_attachment_bytes($1) + app.workspace_import_bytes($1, $2) AS bytes", [job.workspaceId, job.id]);
            let bytes = Number(stored.rows[0]!.bytes);
            for (const p of prepared) {
              if (p.received === null) {
                left.push({ path: p.write.path, what: "attachment", why: p.problem! });
                continue;
              }
              const known = await db.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1 AND content_hash = $2 LIMIT 1", [job.workspaceId, p.received.hash]);
              if (known.rows.length === 0 && bytes + p.received.size > quotaBytes) {
                left.push({ path: p.write.path, what: "attachment", why: "the workspace's storage is full" });
                continue;
              }
              if (known.rows.length === 0) bytes += p.received.size;
              await files.keep(p.received, job.workspaceId);
              kept.add(p);
              await db.query(
                `INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (id) DO NOTHING`,
                [p.write.id, job.workspaceId, p.write.pageId, p.received.hash, p.received.size, mediaTypeOf(p.received.head), safeName(p.write.name), actor],
              );
            }
          }
          for (const item of batch.items) {
            await db.query(
              `INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, source_hash, output_hash, body_hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               ON CONFLICT DO NOTHING`,
              [job.workspaceId, job.sourceKey, item.path, item.kind, item.pageId, job.id, item.sourceHash, item.outputHash, bodyHashes.get(item.pageId) ?? item.bodyHash],
            );
          }
          const result: Result = { counts: row.result?.counts ?? plan.counts, left: [...(row.result?.left ?? []), ...left] };
          await db.query("UPDATE app.import_job SET cursor = cursor + 1, result = $2, updated_at = now() WHERE id = $1", [job.id, result]);
        },
      },
    );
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
  const plan = planImport(job.id, await raw.loadBundle(job.id), job.choices!);
  let opened: Promise<ReadonlyMap<string, Source>> | null = null;
  const sources = () => (opened ??= sourcesOf(pool, raw, job.id));
  for (let index = job.cursor; index < plan.batches.length; index++) {
    if (deps.stopping?.() === true) return;
    await deps.renew?.();
    try {
      await writeBatch(deps, job, plan, index, sources);
    } catch (error) {
      if (error instanceof Stopped) return;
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
  await transition(pool, job.id, ["writing"], "done", { result: { counts, left: [...plan.left, ...during], top: plan.top } });
}
