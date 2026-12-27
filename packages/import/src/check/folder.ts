import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS } from "../limits.ts";
import { HiddenFolders, isSystem, type Ignored } from "../archive/noise.ts";
import type { ImportInput } from "../types.ts";

/**
 * An export folder as importer input (docs/design/partner-demo.md, 1c). Files operating systems add on their own,
 * links, and anything that isn't a plain file or folder are left out and listed, so they neither count as content nor
 * show as failures. A file larger than a whole import is listed, not read. Paths are relative to the folder, with
 * forward slashes; the importer's own rules judge them.
 */

export type { Ignored };
export type FolderInput = { input: ImportInput; ignored: Ignored[]; truncated: boolean };

export function readFolder(root: string): FolderInput {
  const input: ImportInput = [];
  const ignored: Ignored[] = [];
  const hidden = new HiddenFolders(ignored);
  let truncated = false;
  // Iterative, and in name order within each folder (its files, then its subfolders), so the order and the stopping
  // point don't depend on the file system.
  const stack: string[] = [""];
  while (stack.length > 0) {
    const relative = stack.pop()!;
    const names = readdirSync(join(root, relative)).sort();
    const folders: string[] = [];
    for (const name of names) {
      const path = relative === "" ? name : `${relative}/${name}`;
      const stat = lstatSync(join(root, path));
      if (stat.isSymbolicLink()) ignored.push({ path, why: "link" });
      else if (isSystem(name, stat.isDirectory())) ignored.push({ path, why: "system file" });
      else if (stat.isDirectory()) folders.push(path);
      else if (!stat.isFile()) ignored.push({ path, why: "not a file" });
      else if (hidden.leaves(path, false)) continue;
      else if (stat.size > LIMITS.totalBytes) ignored.push({ path, why: "too large" });
      // One past the importer's file limit, so it reports the overflow itself; nothing beyond that is read.
      else if (input.length > LIMITS.files) truncated = true;
      else input.push({ path, bytes: new Uint8Array(readFileSync(join(root, path))) });
    }
    for (const folder of folders.reverse()) stack.push(folder);
  }
  return { input, ignored, truncated };
}
