import { replaceBody, yDocToDoc } from "@workspace/editor";
import type { ProseMirrorJson } from "@workspace/import";
import { PageSocket, type PageHandle } from "@workspace/sync/client";
import { issueToken } from "@workspace/tokens";
import { bodyHashOf } from "./plan.ts";

/**
 * Replacing a re-imported page's body through the sync service (M4 PR 4; docs/design/m4-import.md, "Re-imports";
 * decision 0063): the one way into a page body that isn't an editor. It connects as the member importing, with a token
 * that opens only that page, so the page's access is checked as for the member's own edits, the update gate checks the
 * change, and anyone with the page open sees it at once. A body that no longer reads as the import wrote it was edited
 * in the workspace since, and is left as it is.
 */

export type Replacement = { pageId: string; userId: string; expected: string | null; doc: ProseMirrorJson; hash: string };
/** `same`: the body already reads as the export (a batch written again after a restart). */
export type Replaced = { outcome: "replaced" | "same" | "edited" } | { outcome: "refused"; reason: string };
export type Bodies = { replace(replacement: Replacement): Promise<Replaced> };

const STOPPED = new Set(["rejected", "too-large", "revoked", "expired", "denied", "access-changed", "closed"]);
/** The name others see in the page's presence while the import is on it. */
export const IMPORT_NAME = "Import";

/** Waits until `done` holds, the page stops, or `timeoutMs` passes; says whether `done` held. */
function settle(handle: PageHandle, done: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const check = () => {
      if (done()) finish(true);
      else if (STOPPED.has(handle.status)) finish(false);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const stop = handle.onChange(check);
    function finish(held: boolean) {
      clearTimeout(timer);
      stop();
      resolve(held);
    }
    check();
  });
}

export type SyncBodiesOptions = { url: string; secret: string; timeoutMs?: number };

export function syncBodies({ url, secret, timeoutMs = 30_000 }: SyncBodiesOptions): Bodies {
  return {
    async replace({ pageId, userId, expected, doc, hash }) {
      const socket = new PageSocket(url, { delay: 250, minDelay: 250, maxDelay: 2_000 });
      try {
        const token = issueToken({ sub: userId, name: IMPORT_NAME }, { secret, page: pageId, lifetimeS: Math.max(60, Math.ceil((2 * timeoutMs) / 1000)) });
        const handle = socket.open(pageId, token);
        if (!(await settle(handle, () => handle.status === "open", timeoutMs))) {
          return { outcome: "refused", reason: handle.reason ?? (handle.status === "connecting" ? "the page service didn't answer" : handle.status) };
        }
        if (handle.readOnly) return { outcome: "refused", reason: "you can only view it now" };
        const now = bodyHashOf(yDocToDoc(handle.doc).toJSON());
        if (now === hash) return { outcome: "same" };
        if (expected === null || now !== expected) return { outcome: "edited" };
        replaceBody(handle.doc, doc, "import");
        if (!(await settle(handle, () => handle.saved, timeoutMs))) return { outcome: "refused", reason: handle.reason ?? "the page service didn't save it" };
        return { outcome: "replaced" };
      } catch (error) {
        return { outcome: "refused", reason: (error as Error).message };
      } finally {
        socket.destroy();
      }
    },
  };
}
