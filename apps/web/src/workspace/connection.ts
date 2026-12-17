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

/**
 * Calls `refused` when a page's connection is refused for its token (it stops as "expired"), before the page's own
 * listeners reopen it, so the reopen's token comes from the server and not from a cache (M7 PR 6f). The page adds its
 * listener after `connect` returns, and listeners run in the order they were added.
 */
export function noticingRefusals(connect: Connect, refused: () => void): Connect {
  return (pageId, doc) => {
    const page = connect(pageId, doc);
    let was = page.status;
    page.onChange(() => {
      if (page.status === "expired" && was !== "expired") refused();
      was = page.status;
    });
    return page;
  };
}

/**
 * One websocket to apps/sync shared by every open page; each connect asks `token` for a token. A source that caches
 * tokens, as a link's does, gives `refused`, which hears of each refusal.
 */
export function syncConnector(
  url: string,
  token: (() => Promise<string>) & { refused?: () => void },
  socket: Pick<PageSocket, "destroy"> & { open: (pageId: string, token: () => Promise<string>, doc: Y.Doc) => PageConnection } = new PageSocket(url, BROWSER_BACKOFF),
): { connect: Connect; destroy: () => void } {
  const connect: Connect = (pageId, doc) => socket.open(pageId, token, doc);
  return { connect: token.refused === undefined ? connect : noticingRefusals(connect, token.refused), destroy: () => socket.destroy() };
}

/**
 * apps/sync's address: VITE_SYNC_URL, or /sync on the page's own origin. Same-origin keeps the page's strict
 * Content-Security-Policy (connect-src 'self'): Vite proxies /sync in development, and the host's proxy does in staging.
 */
export function syncUrl(env: { VITE_SYNC_URL?: string | undefined }, where: Pick<Location, "protocol" | "host">): string {
  if (env.VITE_SYNC_URL) return env.VITE_SYNC_URL;
  return `${where.protocol === "https:" ? "wss" : "ws"}://${where.host}/sync`;
}
