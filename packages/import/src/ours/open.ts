import { FORMAT, MANIFEST } from "@workspace/export/workspace";
import { parse as parseYaml } from "yaml";
import { openDrop, type SourceFile } from "../archive/gather.ts";
import { BREATHE_EVERY, breathe } from "../archive/zip.ts";
import { stripRoot } from "../archive/root.ts";
import type { BlobLike } from "../archive/source.ts";
import { normalizeImportPath } from "../paths.ts";
import { exportRoot, OURS_LIMITS, type ExportArchive } from "./read.ts";

/** The most of workspace.yaml read to tell whether an upload is an export. */
const MANIFEST_PEEK = 1024 * 1024;

/**
 * An upload as a whole-workspace export, when it is one (docs/design/workspace-export.md, "Importing it back"): its
 * workspace.yaml, at the top or under one folder, says it's this format. Anything else, a workspace.yaml of some other
 * kind included, is null and is read as any other files are. Whether this export can be read at all (its version, what
 * it must say) is `readWorkspaceExport`'s to say, so a broken export of ours is reported as one rather than read as
 * loose Markdown.
 *
 * Paths are those the import job's writer finds files by: the drop's shared folder taken off, then normalized.
 */
export async function openExport(dropped: readonly { path: string; file: BlobLike }[]): Promise<ExportArchive | null> {
  // Only a ZIP of more entries than any other upload may have is listed again, up to what an export of ours may.
  let opened = await openDrop(dropped);
  if (opened.refused.some((r) => r.reason.code === "archive-too-many-entries")) opened = await openDrop(dropped, OURS_LIMITS.entries);
  const stripped = stripRoot(opened.files.map((f) => f.path));
  const files = new Map<string, SourceFile>();
  for (const [i, file] of opened.files.entries()) {
    if (i % BREATHE_EVERY === BREATHE_EVERY - 1) await breathe();
    const normal = normalizeImportPath(stripped[i]!);
    if (normal.ok && !files.has(normal.path)) files.set(normal.path, file);
  }
  const paths = [...files.keys()];
  const root = exportRoot(paths);
  if (root === null) return null;
  const manifest = files.get(root + MANIFEST)!;
  if (manifest.size > MANIFEST_PEEK) return null;
  let said: unknown;
  try {
    said = parseYaml(new TextDecoder("utf-8", { fatal: true }).decode(await manifest.read(MANIFEST_PEEK)), { maxAliasCount: 0, prettyErrors: false });
  } catch {
    return null;
  }
  if (typeof said !== "object" || said === null || (said as { format?: unknown }).format !== FORMAT) return null;
  return {
    paths,
    size: (path) => files.get(path)?.size ?? 0,
    read: (path) => {
      const file = files.get(path);
      if (file === undefined) return Promise.reject(new Error(`${path} isn't in the upload`));
      return file.read(file.size);
    },
  };
}
