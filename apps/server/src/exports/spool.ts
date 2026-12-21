import type { ExportAttachment, ExportDatabase, ExportPage, ExportPerson } from "@workspace/export/workspace";
import { open, readFile, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ExportScope } from "./jobs.ts";

/**
 * A snapshot of what an export holds, on disk (docs/design/workspace-export.md, "Making the export"): everything read
 * from the database in one transaction, which then ends, so none stays open while pages are written and files copied.
 * The bodies, databases and comments are in one file, end to end, and an index says where each is, so the writer reads
 * one at a time and memory doesn't grow with the workspace's text.
 */

/** Where a record is: its first byte, and its length. */
export type Ref = readonly [at: number, length: number];

export type SpooledComment = { id: string; authorId: string | null; authorName: string; createdAt: string; editedAt: string | null; body: unknown };
/** A thread with its anchor as stored; it becomes offsets once its page's body is decoded. */
export type SpooledThread = { id: string; blockId: string; anchor: { start: string; end: string } | null; quote: string; createdAt: string; resolvedAt: string | null; comments: SpooledComment[] };

export type SnapshotIndex = {
  readonly scope: ExportScope;
  readonly workspace: { readonly id: string; readonly name: string };
  readonly exportedAt: string;
  readonly exporter: ExportPerson;
  readonly people: readonly ExportPerson[];
  readonly pages: readonly ExportPage[];
  readonly attachments: readonly ExportAttachment[];
  readonly leftOut: readonly string[];
  readonly filesLeftOut: readonly string[];
  /** Each page's stored body: its snapshot, then the updates since. */
  readonly bodies: Readonly<Record<string, readonly Ref[]>>;
  readonly databases: Readonly<Record<string, Ref>>;
  readonly threads: Readonly<Record<string, Ref>>;
};

const RECORDS = "records.bin";
const INDEX = "index.json";

export class SpoolWriter {
  private readonly dir: string;
  private readonly handle: FileHandle;
  private at = 0;

  private constructor(dir: string, handle: FileHandle) {
    this.dir = dir;
    this.handle = handle;
  }

  static async create(dir: string): Promise<SpoolWriter> {
    return new SpoolWriter(dir, await open(join(dir, RECORDS), "wx", 0o600));
  }

  async put(bytes: Uint8Array): Promise<Ref> {
    const at = this.at;
    for (let done = 0; done < bytes.length; ) done += (await this.handle.write(bytes, done, bytes.length - done, at + done)).bytesWritten;
    this.at += bytes.length;
    return [at, bytes.length];
  }

  json(value: unknown): Promise<Ref> {
    return this.put(Buffer.from(JSON.stringify(value), "utf8"));
  }

  async close(index: SnapshotIndex): Promise<void> {
    await this.handle.close();
    await writeFile(join(this.dir, INDEX), JSON.stringify(index), { mode: 0o600, flag: "wx" });
  }

  async abandon(): Promise<void> {
    await this.handle.close().catch(() => {});
  }
}

export class SpoolReader {
  readonly index: SnapshotIndex;
  private readonly handle: FileHandle;

  private constructor(index: SnapshotIndex, handle: FileHandle) {
    this.index = index;
    this.handle = handle;
  }

  static async open(dir: string): Promise<SpoolReader> {
    const index = JSON.parse(await readFile(join(dir, INDEX), "utf8")) as SnapshotIndex;
    return new SpoolReader(index, await open(join(dir, RECORDS), "r"));
  }

  private async bytes([at, length]: Ref): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    for (let done = 0; done < length; ) {
      const { bytesRead } = await this.handle.read(out, done, length - done, at + done);
      if (bytesRead === 0) throw new Error("the export's snapshot is cut short");
      done += bytesRead;
    }
    return out;
  }

  private async json<T>(ref: Ref): Promise<T> {
    return JSON.parse(Buffer.from(await this.bytes(ref)).toString("utf8")) as T;
  }

  /** A page's stored body and the updates since, or null when it has none. */
  async body(pageId: string): Promise<Uint8Array[] | null> {
    const refs = Object.hasOwn(this.index.bodies, pageId) ? this.index.bodies[pageId]! : null;
    if (refs === null) return null;
    const out: Uint8Array[] = [];
    for (const ref of refs) out.push(await this.bytes(ref));
    return out;
  }

  async database(id: string): Promise<ExportDatabase> {
    if (!Object.hasOwn(this.index.databases, id)) throw new Error(`the snapshot has no database ${id}`);
    return this.json(this.index.databases[id]!);
  }

  async threads(pageId: string): Promise<SpooledThread[]> {
    return Object.hasOwn(this.index.threads, pageId) ? this.json(this.index.threads[pageId]!) : [];
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}
