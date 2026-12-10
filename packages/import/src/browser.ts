import { BrowserParsePool, type WebWorkerLike } from "./browser-pool.ts";
import { importWith, type ImportHost, type ImportOptions } from "./importer.ts";
import type { ImportBundle, ImportInput } from "./types.ts";

/**
 * The importer in a browser (the import check): parsing in a module Web Worker. Bundlers resolve this file's imports
 * with the "browser" condition, so hashing is `hash.browser.ts` here and in the worker; nothing here may import `node:`.
 */
// The package is typed for Node; this is the one Web Worker it makes. Written as `new Worker(new URL(…, import.meta.url))`
// so bundlers find the worker and build it with the same settings.
declare const Worker: new (url: URL, options: { type: "module" }) => WebWorkerLike;
const createWorker = (): WebWorkerLike => new Worker(new URL("./worker/browser.ts", import.meta.url), { type: "module" });

export const browserHost: ImportHost = { pool: ({ memoryMb: _memoryMb, ...options }) => new BrowserParsePool(createWorker, options) };

/** One worker unless asked for more: a browser tab's memory is the limit, not its cores. */
export const importFiles = (input: ImportInput, options: ImportOptions = {}): Promise<ImportBundle> => importWith(browserHost, input, { workers: 1, ...options });

export { checkReport } from "./check/report.ts";
export { toMarkdown } from "./check/markdown.ts";
export { READER_VERSION, type ImportOptions } from "./importer.ts";
export { LIMITS } from "./limits.ts";
export type * from "./types.ts";
