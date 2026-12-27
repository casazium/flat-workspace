import { formatBytes, formatOf, type Refused } from "../importer.ts";
import { LIMITS, type SizeProfile } from "../limits.ts";
import { because } from "../reasons.ts";
import type { ImportInput } from "../types.ts";
import { HiddenFolders, type Ignored } from "./noise.ts";
import { stripRoot } from "./root.ts";
import { blobSource, type BlobLike } from "./source.ts";
import { ArchiveError, readZip } from "./zip.ts";

/**
 * Turns what a team dropped (a ZIP, a folder or loose files) into importer input under a size profile
 * (import-check plan, sections 3 and 4). Files are read one at a time, never past what the profile has left;
 * attachments a profile doesn't read are passed on by size alone.
 */

/** A file that can be read on request, refusing (with an ArchiveError) rather than produce more than `limit` bytes. */
export type SourceFile = { path: string; size: number; read(limit: number): Promise<Uint8Array> };
export type Gathered = { input: ImportInput; refused: Refused[]; ignored: Ignored[] };
export type GatherHooks = {
  /** A file to leave out: the one the check stopped on last time. */
  skip?: string | null;
  /** Called before each file is read, so a crash while reading can be traced to it. */
  onRead?: (path: string) => void;
};

/** A dropped file, read whole when asked, if it fits. */
export function fileSource(path: string, file: BlobLike): SourceFile {
  return {
    path,
    size: file.size,
    read: async (limit) => {
      if (file.size > limit) throw new ArchiveError(because("import-too-large"));
      return blobSource(file).read(0, file.size);
    },
  };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function gather(files: readonly SourceFile[], profile: SizeProfile, hooks: GatherHooks = {}): Promise<Gathered> {
  const roots = stripRoot(files.map((f) => f.path));
  const ordered = files.map((file, i) => ({ file, path: roots[i]! })).sort((a, b) => cmp(a.path, b.path));
  const out: Gathered = { input: [], refused: [], ignored: [] };
  let total = 0;
  let count = 0;
  for (const { file, path } of ordered) {
    if (hooks.skip != null && path === hooks.skip) {
      out.refused.push({ path, reason: because("check-stopped-here") });
      continue;
    }
    const format = formatOf(path);
    const attachment = format === null;
    // Past the file count, or the bytes left, a file is passed on unread and the importer reports it as too large.
    // One past the count is enough for that; nothing beyond it is listed.
    if (count > LIMITS.files) break;
    count++;
    if (count > LIMITS.files || file.size > profile.totalBytes - total) {
      out.input.push({ path, size: file.size });
      continue;
    }
    if (attachment && !profile.readAttachments) {
      out.input.push({ path, size: file.size });
      total += file.size;
      continue;
    }
    // A page or table over its format's limit is dropped by the importer whatever it holds, so it's passed on unread:
    // a small archive can't make the server inflate hundreds of megabytes only to drop them.
    if (format !== null && file.size > formatBytes(format)) {
      out.input.push({ path, size: file.size });
      total += file.size;
      continue;
    }
    hooks.onRead?.(path);
    try {
      // Never more than its format allows: a ZIP entry that produces more than it declared is refused as it inflates.
      const bytes = await file.read(format === null ? profile.totalBytes - total : Math.min(profile.totalBytes - total, formatBytes(format)));
      out.input.push({ path, bytes });
      total += bytes.length;
    } catch (error) {
      out.refused.push({ path, reason: error instanceof ArchiveError ? error.reason : because("archive-damaged", { detail: (error as Error).message }) });
    }
  }
  return out;
}

/**
 * What a team dropped, as files to gather: one ZIP is opened (a ZIP inside it, or beside other files, stays an
 * attachment), anything else is taken as it is. Archive refusals and noise come back with the files. A ZIP's entries
 * past `maxEntries` aren't listed; an export of ours takes more than loose files do (OURS_LIMITS).
 */
export async function openDrop(dropped: readonly { path: string; file: BlobLike }[], maxEntries: number = LIMITS.files): Promise<{ files: SourceFile[]; refused: Refused[]; ignored: Ignored[] }> {
  const only = dropped.length === 1 ? dropped[0]! : null;
  if (only && /\.zip$/i.test(only.path)) {
    try {
      const listing = await readZip(blobSource(only.file), maxEntries);
      const refused = [...listing.refused];
      if (listing.truncated) refused.push({ path: only.path, reason: because("archive-too-many-entries") });
      return { files: listing.files, refused, ignored: listing.ignored };
    } catch (error) {
      return { files: [], refused: [{ path: only.path, reason: error instanceof ArchiveError ? error.reason : because("archive-damaged", { detail: (error as Error).message }) }], ignored: [] };
    }
  }
  const ignored: Ignored[] = [];
  const hidden = new HiddenFolders(ignored);
  return { files: dropped.filter((d) => !hidden.leaves(d.path, true)).map((d) => fileSource(d.path, d.file)), refused: [], ignored };
}
