import type { CheckReport, ReadingKey } from "@workspace/import/screen";
import { gatedFetch } from "../workspace/api.ts";

/**
 * The import screen's client for apps/server's import jobs (M4 PR 2 and 3; decisions 0061 and 0062). Requests name
 * the workspace in use, as sync token requests do; errors carry the status and, for a piece out of order, how much of
 * the file the server holds, so an upload resumes there.
 */

export type JobState = "uploading" | "reading" | "ready" | "writing" | "done" | "failed" | "cancelled";
export const OPEN_STATES: readonly JobState[] = ["uploading", "reading", "ready", "writing"];
export type Destination = "top" | "private" | "page";

export type PreviewColumn = {
  index: number;
  name: string;
  type: string;
  confidence: "certain" | "needs-confirmation";
  candidates: string[];
  note?: string;
  readings?: ReadingKey[];
  /** Whichever reading is chosen, the cells are the same (decision 0198). */
  alike?: true;
  samples?: string[];
  /** On a re-import, the type the column already has in the workspace: it reads as before (decision 0063). */
  written?: string;
};
export type DatabaseChoice = { title: number | null; columns: string[]; as?: "database" | "pages" };
/** A table, or a folder of pages sharing front matter (`folder`); `fixed`: imported before, and stays as it was. */
export type PreviewDatabase = {
  id: string;
  path: string;
  name: string;
  rows: number;
  columns: PreviewColumn[];
  choice: DatabaseChoice;
  refused: string | null;
  folder?: boolean;
  fixed?: boolean;
  /** It starts with what was chosen the last time the export was imported (decision 0199). */
  kept?: true;
};
/** What importing an export again will do (decision 0063). */
export type Reimport = {
  added: { pages: number; databases: number; rows: number };
  changed: { pages: number; rows: number };
  unchanged: number;
  edited: { path: string; title: string }[];
  left: Left[];
};
export type Preview = {
  counts: { pages: number; databases: number; attachments: number };
  databases: PreviewDatabase[];
  check?: CheckReport;
  ignored: { path: string; why: string }[];
  reimport?: Reimport;
  /** Set when the upload is a whole-workspace export from this product (decision 0119). */
  export?: ExportSummary;
};
export type ExportSummary = {
  workspace: string;
  exportedAt: string;
  counts: { pages: number; databases: number; rows: number; comments: number; files: number; private: number };
  notes: number;
};
export type Left = { path: string; what: "page" | "database" | "attachment"; why: string };
export type Made = { id: string; title: string; kind: "page" | "database" };
export type Result = {
  counts: { pages: number; databases: number; rows: number; attachments: number };
  left: Left[];
  top?: Made[];
  /** On a re-import: what it changed, and how much it found unchanged. */
  updated?: { pages: number; rows: number };
  unchanged?: number;
  /** While it's written: how many pages and rows are, of how many (decision 0198). A server from before doesn't say. */
  moved?: { pages: number; rows: number; ofPages: number; ofRows: number };
  /** Once it's done: pages worth opening, and what to put right by hand. */
  look?: Worth[];
  fix?: Fix[];
};
export type Worth = Made & { links: number; tables: number; changed: number; rows: number };
export type Fix = { label: string; plain: string | null; count: number; pages: Made[]; files: string[]; more: number };
/** What the member chose so far, as the server keeps it until the import starts. */
export type Draft = { databases: Record<string, DatabaseChoice>; beside: string[] };
export type JobView = {
  id: string;
  mine: boolean;
  state: JobState;
  destination: Destination;
  parentId: string | null;
  sourceKey: string;
  problem: string | null;
  files: { count: number; bytes: number; received: number; incomplete: { path: string; size: number; received: number }[] };
  progress: { batches: number | null; done: number };
  preview: Preview | null;
  draft?: Draft | null;
  result: Result | null;
  createdAt: string;
  finishedAt: string | null;
  /** Whether you can move what it made to the trash (decision 0154), and what went if someone did. A server from before says neither. */
  canTakeBack?: boolean;
  takenBack?: TakenBack | null;
};
export type BackCounts = { pages: number; databases: number; rows: number };
export type TakenBack = BackCounts & { at: string; stayed: number };
/** Why a page stays when its import is taken back. */
export type Why = "words" | "place" | "table" | "shared" | "comments" | "added" | "holds" | "inside";
/** What taking an import back would do now; `stays` names only some of `stayed`. */
export type Look = { goes: BackCounts; stayed: number; stays: { id: string; title: string; kind: "page" | "database"; why: Why }[]; trashed: number };
/**
 * For each database to write, its title column and each column's type: the inferred one, "text" or a reading; and
 * for a folder, whether it's a database or pages. `startBody` sends only what the server lets the member choose.
 */
export type StartChoices = Record<string, { title: number | null; columns: Record<number, string>; as?: "database" | "pages" }>;
/** The choices as sent: without what a re-import or a folder doesn't let the member choose. */
export type StartBody = Record<string, { title?: number | null; columns: Record<number, string>; as?: "database" | "pages" }>;

export class ImportError extends Error {
  override name = "ImportError";
  readonly status: number;
  /** For a piece out of order: how many bytes of the file the server holds. */
  readonly received: number | null;
  constructor(status: number, message: string, received: number | null = null) {
    super(message);
    this.status = status;
    this.received = received;
  }
}

export type Imports = ReturnType<typeof createImports>;

export function createImports(fetcher: typeof fetch = gatedFetch, workspace: () => string | null = () => null) {
  async function call<T>(method: string, path: string, body?: BodyInit | object, octets = false): Promise<T> {
    const headers: Record<string, string> = {};
    const id = workspace();
    if (id !== null) headers["x-workspace-id"] = id;
    const init: RequestInit = { method, credentials: "same-origin", headers };
    if (body !== undefined) {
      headers["content-type"] = octets ? "application/octet-stream" : "application/json";
      init.body = octets ? (body as BodyInit) : JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await fetcher(path, init);
    } catch {
      throw new ImportError(0, "Can't reach the server.");
    }
    const data = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown; received?: unknown } | null;
    if (!response.ok) {
      const message = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : `the server answered ${response.status}`;
      throw new ImportError(response.status, message, typeof data?.received === "number" ? data.received : null);
    }
    // Every answer is JSON, so one that isn't was cut off on the way.
    if (data === null) throw new ImportError(0, "Can't reach the server.");
    return data as T;
  }
  const job = (id: string) => `/api/imports/${encodeURIComponent(id)}`;
  return {
    list: async () => (await call<{ imports: JobView[] }>("GET", "/api/imports")).imports,
    get: (id: string) => call<JobView>("GET", job(id)),
    create: (to: { destination: Destination; parentId?: string; sourceKey: string }) => call<JobView>("POST", "/api/imports", to),
    /** Sends bytes [offset, offset + piece.size) of a file of `size` bytes; answers how much of it the server holds. */
    piece: async (id: string, path: string, offset: number, size: number, piece: Blob) => {
      const query = new URLSearchParams({ path, offset: String(offset), size: String(size) });
      return (await call<{ received: number }>("PUT", `${job(id)}/files?${query}`, piece, true)).received;
    },
    read: (id: string) => call<JobView>("POST", `${job(id)}/read`, {}),
    /** Keeps the choices made so far, for the import to be started later or elsewhere. */
    choose: async (id: string, databases: StartBody, beside: readonly string[]) => (await call<{ draft: Draft }>("PUT", `${job(id)}/choices`, { databases, beside })).draft,
    start: (id: string, databases: StartBody, beside: readonly string[] = []) => call<JobView>("POST", `${job(id)}/start`, beside.length === 0 ? { databases } : { databases, beside }),
    cancel: (id: string) => call<JobView>("POST", `${job(id)}/cancel`, {}),
    lookBack: (id: string) => call<Look>("GET", `${job(id)}/back`),
    takeBack: (id: string) => call<JobView>("POST", `${job(id)}/back`, {}),
  };
}

/** The server's limit on one piece (apps/server's MAX_PIECE_BYTES). */
export const PIECE_BYTES = 8 * 1024 * 1024;
const RETRIES = 4;

export type UploadFile = { path: string; file: Blob };
export type UploadOptions = {
  pieceBytes?: number;
  /** Bytes the server holds of every file so far, out of all of them. */
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
  /** Waits before a retry; tests pass one that doesn't. */
  wait?: (ms: number) => Promise<void>;
};

const retryable = (error: unknown) => error instanceof ImportError && (error.status === 0 || error.status >= 500 || (error.status === 409 && error.received === null && /already arriving/.test(error.message)));

/**
 * Uploads files to a job in pieces, resuming each where the server holds it: a file sent whole before is skipped, and
 * one cut off part way carries on from there. A dropped connection or a busy server is retried a few times, waiting
 * longer each time; anything else (storage full, too large, the job gone) stops the upload with the server's reason.
 */
export async function uploadFiles(imports: Pick<Imports, "piece">, jobId: string, files: readonly UploadFile[], options: UploadOptions = {}): Promise<void> {
  const { pieceBytes = PIECE_BYTES, onProgress, signal, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = options;
  const total = files.reduce((n, f) => n + f.file.size, 0);
  let before = 0;
  for (const { path, file } of files) {
    let offset = 0;
    let failures = 0;
    for (;;) {
      signal?.throwIfAborted();
      const end = Math.min(file.size, offset + pieceBytes);
      try {
        offset = await imports.piece(jobId, path, offset, file.size, file.slice(offset, end));
        failures = 0;
      } catch (error) {
        if (error instanceof ImportError && error.status === 409 && error.received !== null && error.received !== offset && error.received <= file.size) {
          // The server holds more (or less) than sent: carry on from there.
          offset = error.received;
        } else if (retryable(error) && failures < RETRIES) {
          await wait(500 * 2 ** failures++);
          continue;
        } else throw error;
      }
      onProgress?.(before + offset, total);
      if (offset >= file.size) break;
    }
    before += file.size;
  }
}
