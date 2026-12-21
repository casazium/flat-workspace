import { gatedFetch } from "../workspace/api.ts";

/** The export screen's client for apps/server's export jobs (docs/design/workspace-export.md; decision 0120). */
export type ExportState = "queued" | "running" | "ready" | "failed" | "cancelled" | "deleted";
export type ExportScope = "workspace" | "private";
export type ExportView = {
  id: string;
  scope: ExportScope;
  state: ExportState;
  problem: string | null;
  done: number;
  total: number | null;
  bytes: number | null;
  createdAt: string;
  expiresAt: string | null;
};
/** The person's own exports, newest first; what their role may export; and how many more they may ask for today. */
export type ExportList = { scope: ExportScope; left: number; exports: ExportView[] };

export class ExportError extends Error {
  override name = "ExportError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Exports = ReturnType<typeof createExports>;

export function createExports(fetcher: typeof fetch = gatedFetch, workspace: () => string | null = () => null) {
  async function call<T>(method: string, path: string, body?: object): Promise<T> {
    const headers: Record<string, string> = {};
    const id = workspace();
    if (id !== null) headers["x-workspace-id"] = id;
    const init: RequestInit = { method, credentials: "same-origin", headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetcher(path, init).catch(() => null);
    const data = (await response?.json().catch(() => null)) as { error?: unknown } | null | undefined;
    if (response === null || (response.ok && data == null)) throw new ExportError(0, "Can't reach the server.");
    if (!response.ok) throw new ExportError(response.status, typeof data?.error === "string" ? data.error : `the server answered ${response.status}`);
    return data as T;
  }
  const at = (id: string) => `/api/exports/${encodeURIComponent(id)}`;
  return {
    list: () => call<ExportList>("GET", "/api/exports"),
    ask: () => call<ExportView>("POST", "/api/exports", {}),
    /** Cancels an export being made, or deletes one that is ready. */
    remove: (id: string) => call<ExportView>("DELETE", at(id)),
    /** Where the browser downloads it from, with the session's own cookie. */
    href: (id: string) => `${at(id)}/download`,
  };
}
