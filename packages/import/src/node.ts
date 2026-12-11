import { importWith, type ImportHost, type ImportOptions } from "./importer.ts";
import { ParsePool } from "./pool.ts";
import type { ImportBundle, ImportInput } from "./types.ts";

/** The importer on Node: parsing in worker threads with memory and stack limits. */
export const nodeHost: ImportHost = { pool: (options) => new ParsePool(options) };

export const importFiles = (input: ImportInput, options: ImportOptions = {}): Promise<ImportBundle> => importWith(nodeHost, input, options);
