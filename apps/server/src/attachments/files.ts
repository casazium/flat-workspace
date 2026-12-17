import { createHash, randomBytes } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Where attachments' bytes are kept (M4 PR 1; decision 0060): a folder on a disk the deployment gives the server, behind
 * this small interface, so an S3-compatible store can replace it later without touching the routes.
 *
 * Files are kept by workspace and SHA-256, so one workspace's copies of a file share their bytes and two workspaces'
 * never do. An upload is written to a temporary file while its hash and size are counted, and moved into place only
 * once the database has recorded it; a crash in between leaves a temporary file or an unrecorded file, which `sweep`
 * removes.
 */

/** An upload written to a temporary file: its SHA-256, size and first bytes, which say what kind of file it is. */
export type Received = { temp: string; hash: string; size: number; head: Uint8Array };

/** An upload over the size limit; nothing is kept. */
export class TooLarge extends Error {
  override name = "TooLarge";
}

export interface FileStore {
  /** Writes the stream to a temporary file, refusing past `maxBytes`. */
  receive(stream: Readable, maxBytes: number): Promise<Received>;
  /** Moves a received file into the workspace's files; a file already there with the same bytes is kept as it is. */
  keep(received: Received, workspaceId: string): Promise<void>;
  /** Deletes a received file that won't be kept. */
  discard(received: Received): Promise<void>;
  /** A received file's bytes, for the malware scanner (M7 PR 6c). */
  readReceived(received: Received): Readable;
  /** The workspace's file with this hash, or null if there is none. */
  open(workspaceId: string, hash: string): Promise<ReadStream | null>;
  /**
   * Deletes temporary files, and kept files `deletable` removes (by calling `remove`, under its own lock, and answering
   * true), once older than `graceMs`, so an upload in flight is never swept. Returns how many files were deleted.
   */
  sweep(deletable: (workspaceId: string, hash: string, remove: () => Promise<void>) => Promise<boolean>, graceMs: number, now?: number): Promise<number>;
}

/** How many bytes of an upload are kept to tell what kind of file it is. */
export const HEAD_BYTES = 16;
const HASH = /^[0-9a-f]{64}$/;
const WORKSPACE_FILE = "workspace";

/** A workspace's folder name: its id hashed, since an id may hold characters a file name can't. */
export const workspaceFolder = (workspaceId: string): string => createHash("sha256").update(workspaceId, "utf8").digest("hex");

export class DiskFiles implements FileStore {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  private get tempDir() {
    return join(this.root, "tmp");
  }

  private path(workspaceId: string, hash: string): string {
    if (!HASH.test(hash)) throw new RangeError("not a SHA-256 hash");
    return join(this.root, "files", workspaceFolder(workspaceId), hash.slice(0, 2), hash);
  }

  async receive(stream: Readable, maxBytes: number): Promise<Received> {
    await mkdir(this.tempDir, { recursive: true });
    const temp = join(this.tempDir, `${Date.now()}-${randomBytes(12).toString("hex")}`);
    const hash = createHash("sha256");
    const head = new Uint8Array(HEAD_BYTES);
    let size = 0;
    // Past the limit the rest is read and dropped, so the client gets its 413 rather than a cut connection, but only up
    // to a few times the limit: a sender who keeps going is cut off.
    const drainLimit = maxBytes * 4 + 1024 * 1024;
    const counter = async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        if (size < HEAD_BYTES) head.set(chunk.subarray(0, HEAD_BYTES - size), size);
        size += chunk.length;
        if (size > drainLimit) throw new TooLarge(`files may be at most ${maxBytes} bytes`);
        if (size > maxBytes) continue;
        hash.update(chunk);
        yield chunk;
      }
    };
    // The file is opened before anything is written, so a failure can always remove it: no write is still opening it.
    // The stream closes it when it finishes; a failed one may not have, so it's closed again then, harmlessly.
    const handle = await open(temp, "wx");
    try {
      await pipeline(stream, counter, handle.createWriteStream());
      if (size > maxBytes) throw new TooLarge(`files may be at most ${maxBytes} bytes`);
    } catch (error) {
      await handle.close().catch(() => {});
      await rm(temp, { force: true });
      throw error;
    }
    return { temp, hash: hash.digest("hex"), size, head: head.slice(0, Math.min(size, HEAD_BYTES)) };
  }

  async keep(received: Received, workspaceId: string): Promise<void> {
    const target = this.path(workspaceId, received.hash);
    const folder = join(this.root, "files", workspaceFolder(workspaceId));
    await mkdir(join(folder, received.hash.slice(0, 2)), { recursive: true });
    // The sweep reads which workspace a folder is, to ask the database whether its files are used.
    await writeFile(join(folder, WORKSPACE_FILE), workspaceId, { flag: "w" });
    const there = await stat(target).then(
      () => true,
      () => false,
    );
    if (there) {
      // Touched, so the sweep sees it as new. Callers keep a file under the workspace's attachments lock, which the
      // sweep's `deletable` takes too, so it's never removed before the row naming it is written.
      const now = new Date();
      await utimes(target, now, now);
      await rm(received.temp, { force: true });
    } else await rename(received.temp, target);
  }

  async discard(received: Received): Promise<void> {
    await rm(received.temp, { force: true });
  }

  readReceived(received: Received): Readable {
    return createReadStream(received.temp);
  }

  async open(workspaceId: string, hash: string): Promise<ReadStream | null> {
    const path = this.path(workspaceId, hash);
    const there = await stat(path).then(
      (s) => s.isFile(),
      () => false,
    );
    return there ? createReadStream(path) : null;
  }

  /** Whether the workspace's file with this hash is here. */
  async has(workspaceId: string, hash: string): Promise<boolean> {
    return stat(this.path(workspaceId, hash)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  /**
   * Every kept file, by workspace and hash, for the check after a restore. A folder whose workspace can't be named is
   * given as `workspaceId: null` with its folder's name, for a person to look at.
   */
  async *list(): AsyncGenerator<{ workspaceId: string | null; folder: string; hash: string }> {
    const files = join(this.root, "files");
    for (const folder of (await readdir(files).catch(() => [] as string[])).sort()) {
      const named = await readFile(join(files, folder, WORKSPACE_FILE), "utf8").catch(() => null);
      const workspaceId = named !== null && workspaceFolder(named) === folder ? named : null;
      for (const prefix of (await readdir(join(files, folder)).catch(() => [] as string[])).sort()) {
        if (prefix === WORKSPACE_FILE) continue;
        for (const hash of (await readdir(join(files, folder, prefix)).catch(() => [] as string[])).sort()) {
          if (HASH.test(hash)) yield { workspaceId, folder, hash };
        }
      }
    }
  }

  async sweep(deletable: (workspaceId: string, hash: string, remove: () => Promise<void>) => Promise<boolean>, graceMs: number, now = Date.now()): Promise<number> {
    let deleted = 0;
    const old = async (path: string) => {
      const s = await stat(path).catch(() => null);
      return s !== null && now - s.mtimeMs > graceMs;
    };
    for (const name of await readdir(this.tempDir).catch(() => [] as string[])) {
      const path = join(this.tempDir, name);
      if (await old(path)) {
        await rm(path, { force: true, recursive: true });
        deleted++;
      }
    }
    const files = join(this.root, "files");
    for (const folder of await readdir(files).catch(() => [] as string[])) {
      const workspaceId = await readFile(join(files, folder, WORKSPACE_FILE), "utf8").catch(() => null);
      // A folder whose workspace can't be named is left for a person to look at, never guessed at.
      if (workspaceId === null || workspaceFolder(workspaceId) !== folder) continue;
      for (const prefix of await readdir(join(files, folder)).catch(() => [] as string[])) {
        if (prefix === WORKSPACE_FILE) continue;
        for (const hash of await readdir(join(files, folder, prefix)).catch(() => [] as string[])) {
          const path = join(files, folder, prefix, hash);
          if (!HASH.test(hash) || !(await old(path))) continue;
          if (await deletable(workspaceId, hash, () => rm(path, { force: true }))) deleted++;
        }
      }
    }
    return deleted;
  }
}
