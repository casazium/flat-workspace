import { BROWSER_BACKOFF, PageSocket, type PageStatus } from "@workspace/sync/client";
import type * as Y from "yjs";

/** What the editor page needs from a page-body connection; apps/sync's PageHandle is one, and tests use a fake. */
export type PageConnection = {
  readonly status: PageStatus;
  readonly saved: boolean;
  /** The server opened the page view only (M2 PR 6b). */
  readonly readOnly: boolean;
  /** When the connection stopped, edits were waiting that the server hadn't acknowledged. */
  readonly unsent: boolean;
  onChange(listener: () => void): () => void;
  close(): void;
};
export type Connect = (pageId: string, doc: Y.Doc) => PageConnection;

/** One websocket to apps/sync shared by every open page; each connect fetches a fresh token from apps/server. */
export function syncConnector(url: string, token: () => Promise<string>): { connect: Connect; destroy: () => void } {
  const socket = new PageSocket(url, BROWSER_BACKOFF);
  return { connect: (pageId, doc) => socket.open(pageId, token, doc), destroy: () => socket.destroy() };
}

/**
 * apps/sync's address: VITE_SYNC_URL, or /sync on the page's own origin. Same-origin keeps the page's strict
 * Content-Security-Policy (connect-src 'self'): Vite proxies /sync in development, and the host's proxy does in staging.
 */
export function syncUrl(env: { VITE_SYNC_URL?: string | undefined }, where: Pick<Location, "protocol" | "host">): string {
  if (env.VITE_SYNC_URL) return env.VITE_SYNC_URL;
  return `${where.protocol === "https:" ? "wss" : "ws"}://${where.host}/sync`;
}
