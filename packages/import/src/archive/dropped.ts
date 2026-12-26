import { LIMITS } from "../limits.ts";
import { HiddenFolders, isSystem, type Ignored } from "./noise.ts";
import type { BlobLike } from "./source.ts";

/**
 * What a drop or a file picker gives a page, as paths and files (import-check plan, section 4). A dropped folder is
 * walked iteratively, calling `readEntries` until it returns nothing, since browsers hand entries over in batches.
 * The browser's entry types are described here rather than taken from the DOM, so this runs (and is tested) anywhere.
 */
export type FileLike = BlobLike & { name: string; webkitRelativePath?: string };
export type EntryLike = {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file?(ok: (file: FileLike) => void, fail: (error: unknown) => void): void;
  createReader?(): { readEntries(ok: (entries: EntryLike[]) => void, fail: (error: unknown) => void): void };
};
export type Dropped = { files: { path: string; file: FileLike }[]; ignored: Ignored[]; truncated: boolean };

const fileOf = (entry: EntryLike) => new Promise<FileLike>((resolve, reject) => entry.file!(resolve, reject));
const batchOf = (reader: ReturnType<NonNullable<EntryLike["createReader"]>>) => new Promise<EntryLike[]>((resolve, reject) => reader.readEntries(resolve, reject));

export async function walkDropped(roots: readonly EntryLike[]): Promise<Dropped> {
  const out: Dropped = { files: [], ignored: [], truncated: false };
  const hidden = new HiddenFolders(out.ignored);
  // Depth first, in name order within each folder, so the result doesn't depend on the browser's batch order.
  const stack: { entry: EntryLike; path: string }[] = [...roots].sort((a, b) => (a.name < b.name ? 1 : -1)).map((entry) => ({ entry, path: entry.name }));
  while (stack.length > 0) {
    const { entry, path } = stack.pop()!;
    if (isSystem(entry.name, entry.isDirectory)) {
      out.ignored.push({ path, why: "system file" });
    } else if (entry.isDirectory && entry.createReader) {
      const reader = entry.createReader();
      const children: EntryLike[] = [];
      for (let batch = await batchOf(reader); batch.length > 0; batch = await batchOf(reader)) children.push(...batch);
      children.sort((a, b) => (a.name < b.name ? 1 : -1));
      for (const child of children) stack.push({ entry: child, path: `${path}/${child.name}` });
    } else if (entry.isFile && entry.file) {
      if (hidden.leaves(path, true)) continue;
      // One past the importer's limit, so it reports the overflow itself.
      if (out.files.length > LIMITS.files) {
        out.truncated = true;
        break;
      }
      out.files.push({ path, file: await fileOf(entry) });
    } else {
      out.ignored.push({ path, why: "not a file" });
    }
  }
  return out;
}

/** Files from a picker: a folder picker gives each file's path inside the folder, a file picker only names. */
export function pickedFiles(files: Iterable<FileLike>): Dropped {
  const out: Dropped = { files: [], ignored: [], truncated: false };
  const hidden = new HiddenFolders(out.ignored);
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    const parts = path.split("/");
    if (parts.some((part, i) => isSystem(part, i < parts.length - 1))) out.ignored.push({ path, why: "system file" });
    else if (hidden.leaves(path, true)) continue;
    else if (out.files.length > LIMITS.files) out.truncated = true;
    else out.files.push({ path, file });
  }
  return out;
}
