import { decodeDoc, rangesOf, yDocToDoc, type BlockRange } from "@workspace/editor";
import { safeName, writeWorkspace, type ExportSource, type ExportThread } from "@workspace/export/workspace";
import { rm } from "node:fs/promises";
import { DiskFiles } from "../attachments/files.ts";
import { SpoolReader } from "./spool.ts";
import { ZipFileWriter } from "./zip.ts";

/**
 * Writes a snapshot as the export's ZIP (docs/design/workspace-export.md, "The layout"): `packages/export`'s writer over
 * the spooled snapshot, into one folder named for the workspace. It needs no database, so it runs in a worker thread
 * (host.ts), where formulas and long pages don't hold up the server.
 */
export type BuildJob = {
  /** The snapshot's folder. */
  readonly dir: string;
  /** Where the ZIP goes; nothing is there yet. */
  readonly out: string;
  /** The attachments' folder. */
  readonly files: string;
};
export type Progress = { readonly done: number; readonly total: number };
export type Built = { readonly bytes: number };

/** The least time between two reports of progress. */
const REPORT_MS = 250;

export async function buildArchive(job: BuildJob, report: (progress: Progress) => void = () => {}, now: () => number = Date.now): Promise<Built> {
  const spool = await SpoolReader.open(job.dir);
  let zip: ZipFileWriter | null = null;
  try {
    const { index } = spool;
    zip = await ZipFileWriter.create(job.out, new Date(index.exportedAt));
    const archive = zip;
    const files = new DiskFiles(job.files);
    const folder = `${safeName(index.workspace.name)}/`;
    const titles = new Map(index.pages.map((p) => [p.id, p.title]));
    const pageCount = index.pages.length;
    const total = pageCount + index.attachments.length;
    let done = 0;
    let reported = -Infinity;
    const step = () => {
      done++;
      if (now() - reported < REPORT_MS && done < total) return;
      reported = now();
      report({ done: Math.min(done, total), total });
    };

    // A body that can't be decoded is said in workspace.yaml, never passed over silently; the writer reads this list last.
    const leftOut = [...index.leftOut];
    const unreadable = new Set<string>();
    const decoded = async (pageId: string) => {
      const parts = await spool.body(pageId);
      if (parts === null) return null;
      try {
        return decodeDoc(parts[0]!, ...parts.slice(1));
      } catch {
        if (!unreadable.has(pageId)) leftOut.push(`the text of "${titles.get(pageId) ?? ""}", which couldn't be read`);
        unreadable.add(pageId);
        return null;
      }
    };

    const source: ExportSource = {
      workspace: index.workspace,
      exportedAt: index.exportedAt,
      exporter: index.exporter,
      people: index.people,
      pages: index.pages,
      attachments: index.attachments,
      leftOut,
      filesLeftOut: index.filesLeftOut,
      body: async (pageId) => {
        const ydoc = await decoded(pageId);
        if (ydoc === null) return null;
        try {
          return yDocToDoc(ydoc).toJSON();
        } finally {
          ydoc.destroy();
        }
      },
      database: (id) => spool.database(id),
      threads: async (pageId): Promise<ExportThread[]> => {
        // Asked once for each page, after its body.
        step();
        const threads = await spool.threads(pageId);
        const anchored = threads.filter((t) => t.anchor !== null);
        const ydoc = anchored.length === 0 ? null : await decoded(pageId);
        const ranges = new Map<string, BlockRange | null>();
        if (ydoc !== null) {
          const found = rangesOf(ydoc, anchored.map((t) => t.anchor!));
          anchored.forEach((t, i) => ranges.set(t.id, found[i] ?? null));
          ydoc.destroy();
        }
        // The block its text is in now: splitting a block moves the text, and its comment, to a new one.
        return threads.map(({ anchor: _, ...t }) => {
          const range = ranges.get(t.id) ?? null;
          return { ...t, blockId: range?.blockId ?? t.blockId, start: range?.start ?? null, end: range?.end ?? null };
        });
      },
    };
    await writeWorkspace(source, {
      text: (path, text) => archive.add(folder + path, Buffer.from(text, "utf8")),
      file: async (path, attachment) => {
        step();
        const bytes = await files.open(index.workspace.id, attachment.sha256);
        // It was here when the snapshot was taken, and an unused file is kept a week, so this is a fault of the disk.
        if (bytes === null) throw new Error(`the file of attachment ${attachment.id} is gone`);
        await archive.store(folder + path, bytes, attachment.size);
      },
    });
    const bytes = await archive.finish();
    report({ done: total, total });
    return { bytes };
  } catch (error) {
    await zip?.abandon();
    if (zip !== null) await rm(job.out, { force: true });
    throw error;
  } finally {
    await spool.close();
  }
}
