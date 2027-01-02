import type { Role } from "@workspace/access";
import { loadPageAccess } from "@workspace/db/access";
import { checkReport, folderDatabases, LIMITS, readCell, readingsFor, type CheckReport, type ImportBundle, type ImportDatabase, type ImportReport, type ReadingKey, type ReadWorkspace } from "@workspace/import";
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { storageQuota } from "../plans/plans.ts";
import type { Fix, Moved, Worth } from "./after.ts";
import type { OursChoices } from "./ours.ts";
import type { Kept } from "./earlier.ts";
import { databaseRefusal, defaultChoice, NO_EARLIER, type Choices, type ColumnChoice, type DatabaseChoice, type Earlier, type Left, type Made } from "./plan.ts";

/**
 * Import jobs' records and rules (docs/design/m4-import.md, "Jobs" and "Permissions"; decision 0061). The routes and
 * the runner both go through here; every refusal is an ImportError with the status and words the member sees.
 */

export class ImportError extends Error {
  override name = "ImportError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type State = "uploading" | "reading" | "ready" | "writing" | "done" | "failed" | "cancelled";
export const OPEN_STATES: readonly State[] = ["uploading", "reading", "ready", "writing"];
export type DestinationKind = "page" | "top" | "private";

/** A piece of a file is at most 8 MB, so a dropped connection costs at most that much again. */
export const MAX_PIECE_BYTES = 8 * 1024 * 1024;
/** An unfinished job's upload is deleted after 7 days, a finished job's record after 30. */
export const OPEN_DAYS = 7;
export const KEEP_DAYS = 30;
export const MAX_SOURCE_KEY = 300;

/** A column in the preview, with what the member may choose for it. */
/**
 * A column as the preview shows it: its inferred type, the other readings that fit every cell (`readings`, decision
 * 0062), and a few of its cells as written, so the screen can show what each reading makes of them.
 */
export type PreviewColumn = {
  index: number;
  name: string;
  type: string;
  confidence: "certain" | "needs-confirmation";
  candidates: string[];
  note?: string;
  readings?: ReadingKey[];
  /** Whichever of them is chosen, the cells are the same, so there's nothing to decide (decision 0198). */
  alike?: true;
  samples?: string[];
  /** On a re-import, the type a column already written has in the workspace: it's read as before (decision 0063). */
  written?: string;
};
/**
 * A table, or a folder of pages that share front matter (`folder`, decision 0063), which `choice.as` makes a
 * database or leaves as pages. `fixed` says a re-import keeps what the earlier import made of it.
 */
export type PreviewDatabase = { id: string; path: string; name: string; rows: number; columns: PreviewColumn[]; choice: DatabaseChoice; refused: string | null; folder?: boolean; fixed?: boolean;
  /** It starts with what was chosen the last time the export was imported, which isn't what it would start with (decision 0199). */
  kept?: true };
/** What a re-import will do (decision 0063), worked out from the export and what's in the workspace now. */
export type Reimport = {
  added: { pages: number; databases: number; rows: number };
  changed: { pages: number; rows: number };
  unchanged: number;
  /** Changed pages edited in the workspace since: left as they are, unless imported again beside them. */
  edited: { path: string; title: string }[];
  left: Left[];
};
export type Preview = {
  readerVersion: string;
  counts: { pages: number; databases: number; attachments: number };
  databases: PreviewDatabase[];
  report: ImportReport;
  /** The import check's report on the same bundle, as the screen shows it. */
  check?: CheckReport;
  ignored: { path: string; why: string }[];
  /** Set when the export was imported before. */
  reimport?: Reimport;
  /** Set when the upload is a whole-workspace export from this product (decision 0119). */
  export?: ExportSummary;
};
/** What an export holds, as the import screen shows it before it starts. */
export type ExportSummary = {
  workspace: string;
  exportedAt: string;
  counts: { pages: number; databases: number; rows: number; comments: number; files: number; private: number };
  /** What the reader left out or changed, for the result. */
  notes: number;
};
export type Result = {
  counts: { pages: number; databases: number; rows: number; attachments: number };
  left: Left[];
  /** What the job made straight under its destination; set when it's done. */
  top?: Made[];
  /** On a re-import: pages whose bodies and rows whose cells it changed, and what it found unchanged. */
  updated?: { pages: number; rows: number };
  unchanged?: number;
  /** While it's being written: how far it is. */
  moved?: Moved;
  /** Once it's done: pages worth opening, and what to put right by hand (decision 0198). */
  look?: Worth[];
  fix?: Fix[];
};

/** What the member has chosen so far for an import that's ready to start, saved as they choose (decision 0198). */
export type Draft = { databases: Record<string, DatabaseChoice>; beside: string[] };

export type Job = {
  id: string;
  workspaceId: string;
  createdBy: string | null;
  destination: DestinationKind;
  parentId: string | null;
  sourceKey: string;
  state: State;
  problem: string | null;
  preview: Preview | null;
  choices: Choices | null;
  draft: Draft | null;
  cursor: number;
  batches: number | null;
  result: Result | null;
  createdAt: string;
  finishedAt: string | null;
  /** It changed something an earlier import made (decision 0154). */
  changedEarlier: boolean;
  /** How many of its batches recorded what they made: all of `cursor`, unless a server from before wrote some. */
  recorded: number;
  /** When it was taken back, and what went to the trash; null when it wasn't. */
  takenBack: { at: string; pages: number; databases: number; rows: number; stayed: number } | null;
};

const COLUMNS = `id, workspace_id AS "workspaceId", created_by AS "createdBy", destination, parent_id AS "parentId", source_key AS "sourceKey", state,
  problem, preview, choices, draft, cursor, batches, result, created_at AS "createdAt", finished_at AS "finishedAt",
  changed_earlier AS "changedEarlier", recorded, taken_back AS "takenBack"`;

export async function loadJob(db: pg.Pool | pg.ClientBase, id: string, lock = false): Promise<Job | null> {
  const found = await db.query<Job>(`SELECT ${COLUMNS} FROM app.import_job WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  return found.rows[0] ?? null;
}

/** Who is asking about a job: the member who started it, or an owner or admin of its workspace. */
export type Asker = { userId: string; role: Role | null };
const manages = (role: Role | null) => role === "owner" || role === "admin";

/** The job, if the asker may see it; otherwise the same 404 whether it exists or not. */
export function visible(job: Job | null, asker: Asker): Job {
  if (job === null || asker.role === null || asker.role === "guest" || (job.createdBy !== asker.userId && !manages(asker.role))) throw new ImportError(404, "import not found");
  return job;
}

/** Only the member who started a job uploads to it and starts it; owners and admins may only look and cancel. */
export function own(job: Job, asker: Asker): Job {
  if (job.createdBy !== asker.userId) throw new ImportError(403, "only the member who started this import can change it");
  return job;
}

export type NewJob = { userId: string; role: Role; workspaceId: string; destination: DestinationKind; parentId: string | null; sourceKey: string };

/** Makes a job, if the member may import there and the workspace has no import open. */
export async function createJob(pool: pg.Pool, input: NewJob): Promise<Job> {
  const { userId, role, workspaceId, destination, parentId, sourceKey } = input;
  if (role === "guest") throw new ImportError(403, "guests can't import");
  const key = sourceKey.trim();
  if (key.length === 0 || key.length > MAX_SOURCE_KEY) throw new ImportError(400, `name the export in 1 to ${MAX_SOURCE_KEY} characters`);
  // Control characters never belong in a name, and one of them separates a Private import's record key (earlier.ts).
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new ImportError(400, "name the export without control characters");
  if ((destination === "page") !== (parentId !== null)) throw new ImportError(400, "name a page as the destination exactly when importing under one");
  if (parentId !== null) await destinationPage(pool, userId, workspaceId, parentId);
  const id = `j_${randomBytes(18).toString("base64url")}`;
  try {
    await pool.query("INSERT INTO app.import_job (id, workspace_id, created_by, destination, parent_id, source_key) VALUES ($1, $2, $3, $4, $5, $6)", [
      id,
      workspaceId,
      userId,
      destination,
      parentId,
      key,
    ]);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new ImportError(409, "another import is open in this workspace; finish or cancel it first");
    throw error;
  }
  return (await loadJob(pool, id))!;
}

/** A page the member can put new pages under: one they can edit, in the workspace, a page (not a database), not trashed. */
async function destinationPage(pool: pg.Pool, userId: string, workspaceId: string, pageId: string): Promise<{ scope: "workspace" | "private" }> {
  const level = await loadPageAccess(pool, userId, pageId);
  const found = await pool.query<{ workspace_id: string; kind: string; scope: "workspace" | "private"; trashed: boolean }>(
    "SELECT workspace_id, kind, scope, trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = $1",
    [pageId],
  );
  const page = found.rows[0];
  if (level === "none" || page === undefined || page.workspace_id !== workspaceId) throw new ImportError(404, "the destination page wasn't found");
  if (level !== "edit") throw new ImportError(403, "you can view the destination page but not add pages to it");
  if (page.kind !== "page") throw new ImportError(400, "import under a page, not a database or a row");
  if (page.trashed) throw new ImportError(400, "restore the destination page first");
  return { scope: page.scope };
}

/** What a job's upload holds: its files, and whether each has arrived whole. */
export async function filesOf(db: pg.Pool | pg.ClientBase, jobId: string): Promise<{ path: string; size: number; received: number }[]> {
  const found = await db.query<{ path: string; size: string; received: string }>("SELECT path, size, received FROM app.import_file WHERE job_id = $1 ORDER BY path", [jobId]);
  return found.rows.map((r) => ({ path: r.path, size: Number(r.size), received: Number(r.received) }));
}

/**
 * Declares a file at its first piece, within the importer's limits and the workspace's storage, under the same lock
 * attachment uploads take, so an import and an upload can't both squeeze under the quota.
 */
export async function declareFile(pool: pg.Pool, job: Job, path: string, size: number, quotaBytes: number): Promise<void> {
  if (path.length === 0 || path.length > LIMITS.pathChars || !path.isWellFormed()) throw new ImportError(400, `a path is 1 to ${LIMITS.pathChars} characters`);
  if (!Number.isSafeInteger(size) || size < 0) throw new ImportError(400, "a file's size is a whole number of bytes");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [job.workspaceId]);
    const now = await loadJob(client, job.id, true);
    if (now?.state !== "uploading") throw new ImportError(409, "this import isn't taking files any more");
    const known = await client.query<{ size: string }>("SELECT size FROM app.import_file WHERE job_id = $1 AND path = $2", [job.id, path]);
    if (known.rows[0] !== undefined) {
      if (Number(known.rows[0].size) !== size) throw new ImportError(409, `${path} was declared with another size`);
      await client.query("COMMIT");
      return;
    }
    const totals = await client.query<{ files: number; bytes: string; stored: string }>(
      `SELECT count(*)::int AS files, coalesce(sum(size), 0) AS bytes,
              app.workspace_attachment_bytes($2) + app.workspace_import_bytes($2) AS stored
       FROM app.import_file WHERE job_id = $1`,
      [job.id, job.workspaceId],
    );
    const { files, bytes, stored } = totals.rows[0]!;
    if (files >= LIMITS.files) throw new ImportError(413, `an import holds at most ${LIMITS.files} files`);
    if (Number(bytes) + size > LIMITS.totalBytes) throw new ImportError(413, `an import holds at most ${LIMITS.totalBytes} bytes`);
    // The plan's quota (M7 PR 1); `quotaBytes` is Free's, as the server is set up.
    const quota = await storageQuota(client, job.workspaceId, quotaBytes);
    if (Number(stored) + size > quota) throw new ImportError(413, `this workspace's storage is full: it holds ${Number(stored)} of ${quota} bytes`);
    await client.query("INSERT INTO app.import_file (job_id, path, size) VALUES ($1, $2, $3)", [job.id, path, size]);
    await client.query("UPDATE app.import_job SET updated_at = now() WHERE id = $1", [job.id]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function recordReceived(pool: pg.Pool, jobId: string, path: string, received: number): Promise<void> {
  await pool.query("UPDATE app.import_file SET received = $3 WHERE job_id = $1 AND path = $2", [jobId, path, received]);
}

/** Moves a job from one state to another, if it is still in `from`; returns whether it moved. */
/**
 * What an ended job keeps of its preview. The rest is read only while it waits to start, and holds names and a few cells
 * of each table, which would outlive the page they are in now (decision 0164).
 */
export const ENDED_PREVIEW_SQL = "(CASE WHEN preview ? 'export' THEN jsonb_build_object('export', preview -> 'export') END)";

export async function transition(db: pg.Pool | pg.ClientBase, jobId: string, from: readonly State[], to: State, set: { problem?: string; preview?: Preview; choices?: Choices; batches?: number; result?: Result } = {}): Promise<boolean> {
  const ended = to === "done" || to === "failed" || to === "cancelled";
  const moved = await db.query(
    `UPDATE app.import_job SET state = $3, updated_at = now(), lease_until = NULL, draft = NULL,
       problem = coalesce($4, problem),
       preview = CASE WHEN $9 THEN ${ENDED_PREVIEW_SQL} ELSE coalesce($5, preview) END, choices = coalesce($6, choices), batches = coalesce($7, batches),
       result = coalesce($8, result), finished_at = CASE WHEN $9 THEN now() ELSE finished_at END
     WHERE id = $1 AND state = ANY($2)`,
    [jobId, from, to, set.problem ?? null, set.preview ?? null, set.choices ?? null, set.batches ?? null, set.result ?? null, ended],
  );
  return (moved.rowCount ?? 0) > 0;
}

/** Keeps the choices made so far, checked as those it starts with are; the last saved are the ones kept. */
export async function saveDraft(pool: pg.Pool, job: Job, asked: { databases?: unknown; beside?: unknown }): Promise<Draft> {
  const refuse = (state: State) => new ImportError(409, `this import is ${state}; its choices can't be changed now`);
  if (job.state !== "ready" || job.preview === null) throw refuse(job.state);
  const draft: Draft = { databases: confirmChoices(job.preview, asked.databases), beside: confirmBeside(job.preview, asked.beside) };
  const kept = await pool.query("UPDATE app.import_job SET draft = $2, updated_at = now() WHERE id = $1 AND state = 'ready'", [job.id, draft]);
  if (kept.rowCount === 0) throw refuse((await loadJob(pool, job.id))?.state ?? "cancelled");
  return draft;
}

/** The preview the member confirms: the report, and each database with the choices it starts with. */
export const SAMPLES = 3;
const SAMPLE_CHARS = 40;

/**
 * The readings a member may choose for a column besides its inferred type and text: those that read every cell,
 * leaving out the one that would give the inferred values again (a plain number column read as "number", an ISO date
 * column as "date-ymd").
 */
function readingsOf(database: ImportDatabase, index: number): ReadingKey[] {
  const column = database.columns[index]!;
  const same: ReadingKey | null = column.property.type === "number" && column.property.format === "plain" ? "number" : column.property.type === "date" ? "date-ymd" : null;
  return readingsFor(cellsOf(database, index)).filter((key) => key !== same);
}

const cellsOf = (database: ImportDatabase, index: number): string[] => database.rows.map((r) => r.raw[index] ?? "");

/** Whether every reading on offer gives each cell the value it would have anyway, as whole numbers read with a decimal comma do. */
function readsAlike(database: ImportDatabase, index: number, readings: readonly ReadingKey[]): boolean {
  const found = database.columns[index]!.property;
  if (found.type !== "number" || found.format !== "plain") return false;
  const cells = cellsOf(database, index);
  const valueOf = (key: ReadingKey, cell: string) => {
    const read = readCell(key, cell);
    return read.ok ? read.value : undefined;
  };
  return readings.every((key) => cells.every((cell) => valueOf(key, cell) === valueOf("number", cell)));
}

/** The column's first few different cells, as written, cut short. */
function samplesOf(database: ImportDatabase, index: number): string[] {
  const out: string[] = [];
  for (const row of database.rows) {
    const cell = (row.raw[index] ?? "").trim();
    if (cell === "" || out.includes(cell.slice(0, SAMPLE_CHARS))) continue;
    out.push(cell.slice(0, SAMPLE_CHARS));
    if (out.length === SAMPLES) break;
  }
  return out;
}

/** A table's columns as the preview shows them; on a re-import, those written before say how. */
function columnsOf(d: ImportDatabase, written: ReadonlyMap<string, string>): PreviewColumn[] {
  return d.columns.map((c, index) => {
    const readings = readingsOf(d, index);
    return {
      index,
      name: c.property.name,
      type: c.property.type,
      confidence: c.confidence,
      candidates: c.candidates,
      ...(c.note === undefined ? {} : { note: c.note }),
      readings,
      ...(readings.length > 0 && readsAlike(d, index, readings) ? { alike: true as const } : {}),
      samples: samplesOf(d, index),
      ...(written.has(c.property.name) ? { written: written.get(c.property.name)! } : {}),
    };
  });
}

/**
 * The preview the member confirms: the report, each table with the choices it starts with, and each folder of pages
 * sharing front matter, offered as a database. On a re-import (`earlier`), what was written before stays as it was:
 * a column keeps its type, and a folder stays a database or pages.
 */
export function previewOf(bundle: ImportBundle, ignored: readonly { path: string; why: string }[], earlier: Earlier = NO_EARLIER): Preview {
  const writtenOf = (path: string) => {
    const item = earlier.items[path];
    const columns = item?.kind === "database" && item.columns !== null ? item.columns.columns : [];
    return new Map(columns.map((c) => [c.name, earlier.properties[c.property]?.type ?? c.type]));
  };
  const tables = bundle.databases.map((d): PreviewDatabase => ({
    id: d.id,
    path: d.path,
    name: d.name,
    rows: d.rows.length,
    columns: columnsOf(d, writtenOf(d.path)),
    choice: defaultChoice(d),
    refused: databaseRefusal(d),
    ...(earlier.items[d.path] === undefined ? {} : { fixed: true }),
  }));
  const folders = folderDatabases(bundle).map((d): PreviewDatabase => {
    const before = earlier.items[d.path];
    const as = before === undefined ? "database" : before.kind === "database" ? "database" : "pages";
    return {
      id: d.id,
      path: d.path,
      name: d.name,
      rows: d.rows.length,
      columns: columnsOf(d, writtenOf(d.path)),
      choice: { title: null, columns: d.columns.map((): ColumnChoice => "inferred"), as },
      refused: databaseRefusal(d),
      folder: true,
      ...(before === undefined ? {} : { fixed: true }),
    };
  });
  return {
    readerVersion: bundle.readerVersion,
    counts: { pages: bundle.pages.length, databases: bundle.databases.length, attachments: bundle.attachments.length },
    databases: [...tables, ...folders],
    report: bundle.report,
    check: checkReport(bundle),
    ignored: ignored.map((i) => ({ path: i.path, why: i.why })),
  };
}

/**
 * The preview with each table starting as it was read the last time (`kept`, decision 0199), wherever that can still be
 * chosen: columns are matched by name, and one whose cells no longer fit its reading starts as found. A table this
 * import adds to is left alone, as its columns are read as before in any case.
 */
export function withKept(preview: Preview, kept: Readonly<Record<string, Kept>>): Preview {
  const databases = preview.databases.map((d): PreviewDatabase => {
    const before = kept[d.path];
    if (before === undefined || d.fixed === true || d.refused !== null) return d;
    const choice: DatabaseChoice = { ...d.choice, columns: [...d.choice.columns] };
    if (d.folder === true) choice.as = before.kind === "database" ? "database" : "pages";
    if (before.columns !== null) {
      const chosen = new Map(before.columns.columns.map((c) => [c.name, c.choice]));
      for (const column of d.columns) {
        const reading = chosen.get(column.name);
        if (reading === undefined || reading === "inferred" || reading === column.type) continue;
        if (reading === "text" || (column.readings ?? []).includes(reading)) choice.columns[column.index] = reading;
      }
      if (d.folder !== true) {
        const name = before.columns.title ?? before.columns.titleWas ?? null;
        // Without the column that titled them, rows go by the first column still read as text, as ever.
        const title = d.columns.find((c) => c.name === name) ?? d.columns.find((c) => c.type === "text" && ["inferred", "text"].includes(choice.columns[c.index]!));
        choice.title = name === null ? null : (title?.index ?? null);
      }
    }
    const same = choice.title === d.choice.title && choice.as === d.choice.as && choice.columns.every((c, i) => c === d.choice.columns[i]);
    return same ? d : { ...d, choice, kept: true };
  });
  return { ...preview, databases };
}

/**
 * The member's choices, checked against the preview: for each database, a title column (or none) and each column's
 * type: the inferred one, text, or one of the readings the preview offers for it, each of which reads every cell
 * (decision 0062). A database left out keeps its defaults; one past the row cap can't be chosen.
 */
export function confirmChoices(preview: Preview, asked: unknown): Record<string, DatabaseChoice> {
  const given = (asked ?? {}) as Record<string, unknown>;
  if (typeof given !== "object" || Array.isArray(given)) throw new ImportError(400, "databases must be an object");
  const byId = new Map(preview.databases.map((d) => [d.id, d]));
  for (const id of Object.keys(given)) if (!byId.has(id)) throw new ImportError(400, `no database ${id} in this import`);
  const out: Record<string, DatabaseChoice> = {};
  for (const database of preview.databases) {
    if (database.refused !== null) continue;
    const raw = given[database.id] as { title?: unknown; columns?: unknown; as?: unknown } | undefined;
    const choice: DatabaseChoice = { title: database.choice.title, columns: [...database.choice.columns], ...(database.folder === true ? { as: database.choice.as ?? "database" } : {}) };
    if (raw !== undefined) {
      if (raw === null || typeof raw !== "object") throw new ImportError(400, `${database.name}: choices must be an object`);
      if ("as" in raw) {
        if (database.folder !== true) throw new ImportError(400, `${database.name} is a table: it's always a database`);
        if (raw.as !== "database" && raw.as !== "pages") throw new ImportError(400, `${database.name}: as is "database" or "pages"`);
        if (database.fixed === true && raw.as !== database.choice.as) throw new ImportError(400, `${database.name} was imported as ${database.choice.as === "database" ? "a database" : "pages"} before, and stays that way`);
        choice.as = raw.as;
      }
      if (database.folder === true && "title" in raw) throw new ImportError(400, `${database.name}: a folder's rows are titled by their pages`);
      if ("columns" in raw) {
        const columns = raw.columns as Record<string, unknown>;
        if (columns === null || typeof columns !== "object" || Array.isArray(columns)) throw new ImportError(400, `${database.name}: columns must be an object`);
        for (const [index, type] of Object.entries(columns)) {
          const column = database.columns[Number(index)];
          if (column === undefined || String(column.index) !== index) throw new ImportError(400, `${database.name} has no column ${index}`);
          if (column.written !== undefined) throw new ImportError(400, `${database.name}: ${column.name} was imported before, and is read as it was then`);
          const readings: string[] = column.readings ?? [];
          if (type !== column.type && type !== "text" && !readings.includes(type as string)) {
            const allowed = [...new Set([column.type, "text", ...readings])].join(", ");
            throw new ImportError(400, `${database.name}: ${column.name} can be ${allowed}`);
          }
          choice.columns[column.index] = (type === column.type ? "inferred" : type) as ColumnChoice;
        }
      }
      if ("title" in raw && database.fixed === true) throw new ImportError(400, `${database.name}: row titles come from the column they came from before`);
      if ("title" in raw) {
        const title = raw.title;
        if (title !== null && (typeof title !== "number" || !Number.isInteger(title) || database.columns[title] === undefined)) throw new ImportError(400, `${database.name}: the title is a column's index, or null`);
        choice.title = title;
      }
    }
    out[database.id] = choice;
  }
  return out;
}

/** The changed pages, edited since, the member asks to have imported again beside them: each one the preview names. */
export function confirmBeside(preview: Preview, asked: unknown): string[] {
  if (asked === undefined) return [];
  if (!Array.isArray(asked) || !asked.every((p) => typeof p === "string")) throw new ImportError(400, "beside lists paths");
  const edited = new Set((preview.reimport?.edited ?? []).map((e) => e.path));
  for (const path of asked) if (!edited.has(path)) throw new ImportError(400, `${path} isn't a page changed both here and in the export`);
  return [...new Set(asked as string[])];
}

/** Where a job's top-level pages go, read when it starts: the destination's scope and its last child's sort key. */
export async function destinationOf(pool: pg.Pool, job: Job, userId: string): Promise<Choices["destination"]> {
  const scope = job.destination === "private" ? "private" : job.destination === "top" ? "workspace" : (await destinationPage(pool, userId, job.workspaceId, job.parentId ?? "")).scope;
  const last =
    job.parentId === null
      ? await pool.query<{ key: string | null }>(
          `SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = $2 AND (scope = 'workspace' OR owner_id = $3)`,
          [job.workspaceId, scope, userId],
        )
      : await pool.query<{ key: string | null }>(`SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE parent_id = $1`, [job.parentId]);
  return { workspaceId: job.workspaceId, parentId: job.parentId, scope, afterKey: last.rows[0]?.key ?? null };
}

/**
 * What an export's import plans against, read once when it starts (decision 0119): which of the export's people the
 * workspace has, who keep their mentions and person cells, and the last of the importer's own Private pages, which
 * Private pages from the export go after.
 */
export async function oursChoices(pool: pg.Pool, job: Job, userId: string, read: ReadWorkspace): Promise<OursChoices> {
  const ids = read.manifest.people.map((p) => p.id);
  const members = ids.length === 0 ? [] : (await pool.query<{ user_id: string }>("SELECT user_id FROM app.workspace_member WHERE workspace_id = $1 AND user_id = ANY($2) AND removed_at IS NULL ORDER BY user_id", [job.workspaceId, ids])).rows.map((r) => r.user_id);
  const last = await pool.query<{ key: string | null }>(
    `SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = 'private' AND owner_id = $2`,
    [job.workspaceId, userId],
  );
  return { people: members, privateAfterKey: last.rows[0]?.key ?? null, rowsInOrder: true };
}

/** A job as the app shows it: never the raw files' contents, only their names and progress. */
export function jobView(job: Job, files: readonly { path: string; size: number; received: number }[], userId: string | null = null, canTakeBack = false) {
  const mine = userId !== null && job.createdBy === userId;
  // An owner or admin sees another member's import to cancel it or take it back. The pages picked out of it, which may
  // be deep in that member's Private pages, are for whoever ran it.
  const { look: _look, fix: _fix, ...others } = job.result ?? ({} as Partial<Result>);
  return {
    id: job.id,
    /** Whether the asker started it: only they can upload to it and start it. */
    mine,
    state: job.state,
    destination: job.destination,
    parentId: job.parentId,
    sourceKey: job.sourceKey,
    problem: job.problem,
    files: { count: files.length, bytes: files.reduce((n, f) => n + f.size, 0), received: files.reduce((n, f) => n + f.received, 0), incomplete: files.filter((f) => f.received < f.size).map((f) => ({ path: f.path, size: f.size, received: f.received })) },
    progress: { batches: job.batches, done: job.cursor },
    preview: job.preview,
    draft: mine && job.state === "ready" ? job.draft : null,
    result: mine || job.result === null ? job.result : others,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    canTakeBack,
    takenBack: job.takenBack,
  };
}
