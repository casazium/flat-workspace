import type { BlobLike, ImportBundle, Journal, ReadWorkspace } from "@workspace/import";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TooLarge } from "../attachments/files.ts";
import { NO_EARLIER, type Earlier } from "./plan.ts";

/**
 * An import job's raw upload, on the deployment's volume beside the attachments (docs/design/m4-import.md, "Where the
 * export is read"): each file as uploaded, the importer's bundle once read, and the reading journal, under the job's
 * own folder. Kept only while the job is open; the job's end, or the sweep after it, deletes the folder.
 */

export const JOB_ID = /^j_[A-Za-z0-9_-]{16,64}$/;

/** A piece's offset isn't where the file's upload stands: the client resumes from `received`. */
export class OutOfOrder extends Error {
  override name = "OutOfOrder";
  readonly received: number;
  constructor(received: number) {
    super(`this file has ${received} bytes so far; send the piece starting there`);
    this.received = received;
  }
}

export class RawFiles {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  private folder(jobId: string): string {
    if (!JOB_ID.test(jobId)) throw new RangeError("not a job id");
    return join(this.root, jobId);
  }

  /** A file's place in the job's folder: its path hashed, since an export's path may hold anything. */
  private file(jobId: string, path: string): string {
    return join(this.folder(jobId), "files", createHash("sha256").update(path, "utf8").digest("hex"));
  }

  /**
   * Appends a piece at `offset`, which must be where the file stands, refusing past `maxBytes` in the piece or past
   * `size` in the file. A piece that fails leaves the file as it was, so the client sends it again from the same offset.
   */
  async append(jobId: string, path: string, offset: number, size: number, body: Readable, maxBytes: number): Promise<number> {
    const target = this.file(jobId, path);
    await mkdir(join(this.folder(jobId), "files"), { recursive: true });
    const current = await stat(target).then(
      (s) => s.size,
      () => 0,
    );
    if (current !== offset) throw new OutOfOrder(current);
    const limit = Math.min(maxBytes, size - offset);
    let written = 0;
    const counter = async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        written += chunk.length;
        if (written > limit) throw new TooLarge(written > maxBytes ? `a piece may be at most ${maxBytes} bytes` : `the piece goes past the file's ${size} bytes`);
        yield chunk;
      }
    };
    const handle = await open(target, "a");
    try {
      await pipeline(body, counter, handle.createWriteStream());
    } catch (error) {
      await handle.close().catch(() => {});
      // Back to where it stood: a half-written piece isn't kept.
      await truncateTo(target, offset);
      throw error;
    }
    return offset + written;
  }

  /** A file as the importer reads it: its size, and any slice of it read from disk on request. */
  blob(jobId: string, path: string, size: number): BlobLike {
    const target = this.file(jobId, path);
    return {
      size,
      slice: (start, end) => ({
        arrayBuffer: async () => {
          const length = Math.max(0, Math.min(end, size) - start);
          const buffer = new Uint8Array(length);
          if (length === 0) return buffer.buffer;
          const handle = await open(target, "r");
          try {
            let read = 0;
            while (read < length) {
              const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
              if (bytesRead === 0) throw new Error(`file ${path} is shorter than ${size} bytes`);
              read += bytesRead;
            }
          } finally {
            await handle.close();
          }
          return buffer.buffer;
        },
      }),
    };
  }

  async saveBundle(jobId: string, bundle: ImportBundle): Promise<void> {
    const target = join(this.folder(jobId), "bundle.json");
    await mkdir(this.folder(jobId), { recursive: true });
    await writeFile(`${target}.tmp`, JSON.stringify(bundle));
    await rename(`${target}.tmp`, target);
  }

  async loadBundle(jobId: string): Promise<ImportBundle> {
    return JSON.parse(await readFile(join(this.folder(jobId), "bundle.json"), "utf8")) as ImportBundle;
  }

  /** An export as read when the job was read (decision 0119): its maps kept as lists of pairs. */
  async saveExport(jobId: string, read: ReadWorkspace): Promise<void> {
    const target = join(this.folder(jobId), "export.json");
    await mkdir(this.folder(jobId), { recursive: true });
    await writeFile(`${target}.tmp`, JSON.stringify({ ...read, bodies: [...read.bodies], threads: [...read.threads] }));
    await rename(`${target}.tmp`, target);
  }

  async loadExport(jobId: string): Promise<ReadWorkspace> {
    const saved = JSON.parse(await readFile(join(this.folder(jobId), "export.json"), "utf8")) as Omit<ReadWorkspace, "bodies" | "threads"> & { bodies: [string, unknown][]; threads: [string, ReadWorkspace["threads"] extends ReadonlyMap<string, infer T> ? T : never][] };
    return { ...saved, bodies: new Map(saved.bodies), threads: new Map(saved.threads) };
  }

  /** What earlier imports of the export wrote, as read when the job started (decision 0063). */
  async saveEarlier(jobId: string, earlier: Earlier): Promise<void> {
    const target = join(this.folder(jobId), "earlier.json");
    await mkdir(this.folder(jobId), { recursive: true });
    await writeFile(`${target}.tmp`, JSON.stringify(earlier));
    await rename(`${target}.tmp`, target);
  }

  /** The job's earlier imports; none for a job that has none, or started before re-imports existed. */
  async loadEarlier(jobId: string): Promise<Earlier> {
    try {
      return JSON.parse(await readFile(join(this.folder(jobId), "earlier.json"), "utf8")) as Earlier;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return NO_EARLIER;
      throw error;
    }
  }

  /**
   * The reading journal (as the check keeps one): the file being read, written before it's read, so a server that
   * goes down on a file can leave it out when it reads the job again.
   */
  journal(jobId: string): Journal {
    const target = join(this.folder(jobId), "reading");
    return {
      begin: (path) => {
        mkdirSync(this.folder(jobId), { recursive: true });
        writeFileSync(target, path);
      },
      end: () => rmSync(target, { force: true }),
      interrupted: () => {
        try {
          return readFileSync(target, "utf8");
        } catch {
          return null;
        }
      },
    };
  }

  async remove(jobId: string): Promise<void> {
    await rm(this.folder(jobId), { recursive: true, force: true });
  }

  /** Deletes the folders of jobs `open` doesn't name, and anything else in the root that isn't a job's. Returns how many. */
  async sweep(open: (jobId: string) => Promise<boolean>): Promise<number> {
    let deleted = 0;
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      if (JOB_ID.test(name) && (await open(name))) continue;
      await rm(join(this.root, name), { recursive: true, force: true });
      deleted++;
    }
    return deleted;
  }
}

async function truncateTo(path: string, size: number): Promise<void> {
  const handle = await open(path, "r+").catch(() => null);
  if (handle === null) return;
  try {
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}
