/**
 * What the runner asks the page to do, from its query string. Parsed strictly, so a typo fails loudly instead of
 * measuring the wrong thing.
 */
export const VFS_NAMES = ["IDBBatchAtomicVFS", "OPFSCoopSyncVFS"] as const;
export type VfsName = (typeof VFS_NAMES)[number];
export type PageParams =
  | { mode: "sync"; token: string; db: string; vfs: VfsName; worker: boolean; queryRuns: number; writeId: string }
  | { mode: "reopen"; db: string; vfs: VfsName; worker: boolean }
  | { mode: "spin"; iterations: number };

const id = /^[\w.-]{1,100}$/;

function required(search: URLSearchParams, name: string): string {
  const value = search.get(name);
  if (value === null || value === "") throw new RangeError(`${name} is required`);
  return value;
}

function whole(search: URLSearchParams, name: string, min: number, max: number): number {
  const raw = required(search, name);
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new RangeError(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

function common(search: URLSearchParams): { db: string; vfs: VfsName; worker: boolean } {
  const db = required(search, "db");
  if (!id.test(db)) throw new RangeError("db must be 1 to 100 letters, digits, dots, dashes or underscores");
  const vfs = search.get("vfs") ?? "IDBBatchAtomicVFS";
  if (!(VFS_NAMES as readonly string[]).includes(vfs)) throw new RangeError(`vfs must be one of ${VFS_NAMES.join(", ")}`);
  const worker = search.get("worker") ?? "1";
  if (worker !== "0" && worker !== "1") throw new RangeError("worker must be 0 or 1");
  if (worker === "0" && vfs !== "IDBBatchAtomicVFS") throw new RangeError(`${vfs} needs a worker`);
  return { db, vfs: vfs as VfsName, worker: worker === "1" };
}

export function parseParams(query: string): PageParams {
  const search = new URLSearchParams(query);
  const mode = required(search, "mode");
  if (mode === "spin") return { mode, iterations: whole(search, "iterations", 1, 1_000_000_000) };
  if (mode === "reopen") return { mode, ...common(search) };
  if (mode !== "sync") throw new RangeError("mode must be sync, reopen or spin");
  const writeId = required(search, "writeId");
  if (!id.test(writeId)) throw new RangeError("writeId must be 1 to 100 letters, digits, dots, dashes or underscores");
  return { mode, token: required(search, "token"), ...common(search), queryRuns: whole(search, "queryRuns", 1, 1_000), writeId };
}
