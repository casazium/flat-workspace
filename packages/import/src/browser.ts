import { runCheck, type CheckOptions, type CheckResult } from "./archive/check.ts";
import type { BlobLike } from "./archive/source.ts";
import { BrowserParsePool, type WebWorkerLike } from "./browser-pool.ts";
import { importWith, type ImportHost, type ImportOptions } from "./importer.ts";
import { PROFILES } from "./limits.ts";
import type { ImportBundle, ImportInput } from "./types.ts";

/**
 * The importer in a browser (the import check): parsing in a module Web Worker. Bundlers resolve this file's imports
 * with the "browser" condition, so hashing is `hash.browser.ts` here and in the worker; nothing here may import `node:`.
 */
// The package is typed for Node; this is the one Web Worker it makes. Written as `new Worker(new URL(…, import.meta.url))`
// so bundlers find the worker and build it with the same settings.
declare const Worker: new (url: URL, options: { type: "module" }) => WebWorkerLike;
const createWorker = (): WebWorkerLike => new Worker(new URL("./worker/import-worker.ts", import.meta.url), { type: "module" });

export const browserHost: ImportHost = { pool: ({ memoryMb: _memoryMb, ...options }) => new BrowserParsePool(createWorker, options) };

const PROFILE = PROFILES.browser;

/** Under the browser's size profile unless told otherwise: one worker, and less read and held than on Node. */
export const importFiles = (input: ImportInput, options: ImportOptions = {}): Promise<ImportBundle> =>
  importWith(browserHost, input, { workers: PROFILE.workers, totalBytes: PROFILE.totalBytes, outputBytes: PROFILE.outputBytes, ...options });

/** The import check: what was dropped, opened, gathered and imported under the browser profile, with crash recovery. */
export const checkDrop = (dropped: readonly { path: string; file: BlobLike }[], options: Omit<CheckOptions, "profile">): Promise<CheckResult> =>
  runCheck(browserHost, dropped, { profile: PROFILE, ...options });

export { pickedFiles, walkDropped, type Dropped, type EntryLike, type FileLike } from "./archive/dropped.ts";
export { journal, type Journal, type StorageLike } from "./archive/journal.ts";
export type { Ignored } from "./archive/noise.ts";
export type { CheckOptions, CheckResult, Progress } from "./archive/check.ts";
export { PUBLISHED } from "./check/published.ts";
export { scoresByFormat, type FormatScores, type Published } from "./fidelity/scores.ts";
export { percentExact } from "./check/markdown.ts";
export type { Change, CheckReport, Summary } from "./check/report.ts";

export { checkReport } from "./check/report.ts";
export { toMarkdown } from "./check/markdown.ts";
export { READER_VERSION, type ImportOptions } from "./importer.ts";
export { LIMITS, PROFILES, type SizeProfile } from "./limits.ts";
export type * from "./types.ts";
