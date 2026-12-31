import { ExportFormatError, exportRoot, nodeHost, openExport, PROFILES, readWorkspaceExport, runCheck, type ImportHost, type ReadWorkspace, type SizeProfile } from "@workspace/import";
import type pg from "pg";
import { loadEarlier, loadKept, recordKey, recordScope } from "./earlier.ts";
import { filesOf, previewOf, transition, withKept, type Job, type Preview } from "./jobs.ts";
import { reimportOf } from "./reimport.ts";
import type { RawFiles } from "./raw.ts";

/**
 * Reading a job's upload with the importer (docs/design/m4-import.md, "Jobs"): the check's own code, on Node's worker
 * pool at Node's limits, so the preview matches what the import check shows for the same files. Attachments are
 * counted by size and not read here: their bytes are read once, when they're stored.
 */
export const SERVER_PROFILE: SizeProfile = { ...PROFILES.node, readAttachments: false };

/** What the import screen shows of an export before it starts. */
export function exportPreview(read: ReadWorkspace): Preview {
  const kinds = { page: 0, database: 0, row: 0 };
  for (const p of read.pages) kinds[p.kind]++;
  const comments = [...read.threads.values()].reduce((n, list) => n + list.reduce((m, t) => m + t.comments.length, 0), 0);
  return {
    readerVersion: `export-${read.manifest.version}`,
    counts: { pages: kinds.page, databases: kinds.database, attachments: read.files.length },
    databases: [],
    report: { items: [] },
    ignored: [],
    export: {
      workspace: read.manifest.workspace.name,
      exportedAt: read.manifest.exportedAt,
      counts: { pages: kinds.page, databases: kinds.database, rows: kinds.row, comments, files: read.files.length, private: read.pages.filter((p) => p.private).length },
      notes: read.notes.length,
    },
  };
}

/** Reads the job, keeps its bundle beside the upload, and moves it to `ready` with the preview. */
export async function readJob(pool: pg.Pool, raw: RawFiles, job: Job, host: ImportHost = nodeHost): Promise<void> {
  const files = await filesOf(pool, job.id);
  const dropped = files.map((f) => ({ path: f.path, file: raw.blob(job.id, f.path, f.size) }));
  // A whole-workspace export from this product is read on its own path, with its own limits (decision 0119).
  const archive = await openExport(dropped);
  if (archive !== null) {
    let read: ReadWorkspace;
    try {
      read = await readWorkspaceExport(archive);
    } catch (error) {
      if (!(error instanceof ExportFormatError)) throw error;
      await transition(pool, job.id, ["reading"], "failed", { problem: `This export can't be imported: ${error.message}.` });
      return;
    }
    // The reader's file paths are within the export's folder; the writer finds the upload's files by their whole path.
    const root = exportRoot(archive.paths) ?? "";
    read = { ...read, files: read.files.map((f) => ({ ...f, path: root + f.path })) };
    await raw.saveExport(job.id, read);
    await transition(pool, job.id, ["reading"], "ready", { preview: exportPreview(read) });
    return;
  }
  const journal = raw.journal(job.id);
  // A file the last read stopped on (the server went down reading it) is left out this time, and the report says so.
  const { bundle, ignored } = await runCheck(host, dropped, { profile: SERVER_PROFILE, journal, skip: journal.interrupted() });
  await raw.saveBundle(job.id, bundle);
  // An export imported before (decision 0063): what's there already shapes the preview, and it says what will change.
  const earlier = await loadEarlier(pool, job.workspaceId, recordKey(job.sourceKey, await recordScope(pool, job), job.createdBy), job.createdBy);
  const found = previewOf(bundle, ignored, earlier);
  // What was chosen for its tables the last time, even if that import was taken back (decision 0199).
  const preview = withKept(found, await loadKept(pool, job.workspaceId, job.sourceKey, job.createdBy, found.databases.map((d) => d.path)));
  if (Object.keys(earlier.items).length > 0) preview.reimport = await reimportOf(pool, job, bundle, preview, earlier);
  await transition(pool, job.id, ["reading"], "ready", { preview });
}
