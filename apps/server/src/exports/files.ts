import { mkdir, open, readdir, rm, statfs, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { EXPORT_ID, ExportProblem } from "./jobs.ts";

/**
 * Exports on disk (docs/design/workspace-export.md, "Where it lives"): a folder of their own beside the attachments,
 * which backups leave out and the attachments' sweep never looks in. Each job has a folder there, named by its id,
 * holding its ZIP and, while it is made, its snapshot; both are named by the token of the server making them.
 */

const TOKEN = /^[0-9a-f]{32}$/;
/** Room kept free for everything else on the disk. */
export const SPARE_BYTES = 1024 ** 3;
export const NO_ROOM = "The server doesn't have enough free disk space for this export now. Try again later, or ask whoever runs it.";

export type FreeBytes = (dir: string) => Promise<number>;
const freeBytes: FreeBytes = async (dir) => {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
};

export class ExportFiles {
  readonly root: string;
  private readonly free: FreeBytes;

  constructor(root: string, free: FreeBytes = freeBytes) {
    this.root = root;
    this.free = free;
  }

  private folder(id: string): string {
    if (!EXPORT_ID.test(id)) throw new RangeError("not an export's id");
    return join(this.root, id);
  }
  private named(id: string, token: string, suffix = ""): string {
    if (!TOKEN.test(token)) throw new RangeError("not an export's token");
    return join(this.folder(id), token + suffix);
  }

  zip(id: string, token: string): string {
    return this.named(id, token, ".zip");
  }

  /** An empty folder for a job's snapshot. */
  async work(id: string, token: string): Promise<string> {
    const dir = this.named(id, token);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Deletes what one server made of a job, leaving another server's alone. */
  async removeWork(id: string, token: string): Promise<void> {
    await rm(this.named(id, token), { recursive: true, force: true });
    await rm(this.zip(id, token), { force: true });
  }

  /** Deletes all of a finished job's but its ZIP: its snapshot, and what a server that died making it left. */
  async keepOnlyZip(id: string, token: string): Promise<void> {
    for (const name of await readdir(this.folder(id))) if (name !== `${token}.zip`) await rm(join(this.folder(id), name), { recursive: true, force: true });
  }

  /** Deletes everything of a job's. */
  async remove(id: string): Promise<void> {
    await rm(this.folder(id), { recursive: true, force: true });
  }

  /** The finished ZIP, open to read, or null when it isn't here. */
  async open(id: string, token: string): Promise<FileHandle | null> {
    try {
      return await open(this.zip(id, token), "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  /** Refuses an export the disk hasn't room for: twice its bodies and files (the snapshot and the ZIP), and some spare. */
  async room(bytes: number): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await this.free(this.root)) < bytes * 2 + SPARE_BYTES) throw new ExportProblem(NO_ROOM);
  }

  /** Whether the disk has fallen so low, while an export is made, that it must stop. */
  async low(): Promise<boolean> {
    return (await this.free(this.root)) < SPARE_BYTES / 2;
  }

  /** Deletes the folders of jobs `keep` doesn't name. Returns how many. */
  async sweep(keep: (ids: readonly string[]) => Promise<ReadonlySet<string>>): Promise<number> {
    const ids = (await readdir(this.root).catch(() => [] as string[])).filter((name) => EXPORT_ID.test(name));
    if (ids.length === 0) return 0;
    const kept = await keep(ids);
    const gone = ids.filter((id) => !kept.has(id));
    for (const id of gone) await this.remove(id);
    return gone.length;
  }
}
