import { nodeHost, PROFILES, runCheck, type ImportHost, type SizeProfile } from "@workspace/import";
import type pg from "pg";
import { loadEarlier, recordKey, recordScope } from "./earlier.ts";
import { filesOf, previewOf, transition, type Job } from "./jobs.ts";
import { reimportOf } from "./reimport.ts";
import type { RawFiles } from "./raw.ts";

/**
 * Reading a job's upload with the importer (docs/design/m4-import.md, "Jobs"): the check's own code, on Node's worker
 * pool at Node's limits, so the preview matches what the import check shows for the same files. Attachments are
 * counted by size and not read here: their bytes are read once, when they're stored.
 */
export const SERVER_PROFILE: SizeProfile = { ...PROFILES.node, readAttachments: false };

/** Reads the job, keeps its bundle beside the upload, and moves it to `ready` with the preview. */
export async function readJob(pool: pg.Pool, raw: RawFiles, job: Job, host: ImportHost = nodeHost): Promise<void> {
  const files = await filesOf(pool, job.id);
  const dropped = files.map((f) => ({ path: f.path, file: raw.blob(job.id, f.path, f.size) }));
  const journal = raw.journal(job.id);
  // A file the last read stopped on (the server went down reading it) is left out this time, and the report says so.
  const { bundle, ignored } = await runCheck(host, dropped, { profile: SERVER_PROFILE, journal, skip: journal.interrupted() });
  await raw.saveBundle(job.id, bundle);
  // An export imported before (decision 0063): what's there already shapes the preview, and it says what will change.
  const earlier = await loadEarlier(pool, job.workspaceId, recordKey(job.sourceKey, await recordScope(pool, job), job.createdBy), job.createdBy);
  const preview = previewOf(bundle, ignored, earlier);
  if (Object.keys(earlier.items).length > 0) preview.reimport = await reimportOf(pool, job, bundle, preview, earlier);
  await transition(pool, job.id, ["reading"], "ready", { preview });
}
