import { parseDoc, replaceBody, yDocToDoc, type PairBy } from "@workspace/editor";
import type { ProseMirrorJson } from "@workspace/import";
import { PageSocket, type PageHandle } from "@workspace/sync/client";
import { issueToken, type KeepKind } from "@workspace/tokens";
import { bodyHashOf } from "./plan.ts";

/**
 * Replacing a page's body through the sync service: the one way into a page body that isn't an editor. A re-import
 * (M4 PR 4; docs/design/m4-import.md, "Re-imports"; decision 0063) and a version restored (M5 PR 4; decision 0068) both
 * use it. It connects as the member asking, with a token that opens only that page, so the page's access is checked as
 * for the member's own edits, the update gate checks the change, and anyone with the page open sees it at once. The
 * token also has the service keep the page as it was just before, in its history.
 *
 * A re-import leaves a body that no longer reads as the import wrote it: it was edited in the workspace since.
 */

export type Replacement = { pageId: string; userId: string; expected: string | null; doc: ProseMirrorJson; hash: string };
type Refusal = { outcome: "refused"; reason: string };
/** `same`: the body already reads as the export (a batch written again after a restart). */
export type Replaced = { outcome: "replaced" | "same" | "edited" } | Refusal;
export type Restored = { outcome: "restored" | "same" } | Refusal;
export type Bodies = {
  replace(replacement: Replacement): Promise<Replaced>;
  /** Makes the body read as `doc`, whatever it holds now. */
  restore(restoring: { pageId: string; userId: string; doc: object; by: PairBy }): Promise<Restored>;
};

const STOPPED = new Set(["rejected", "too-large", "revoked", "expired", "denied", "blocked", "access-changed", "closed"]);
/** The name others see in the page's presence while the import is on it. */
export const IMPORT_NAME = "Import";
export const RESTORE_NAME = "Page history";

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
  /**
   * Opens the page as `userId` and hands its document to `change`, which returns an outcome to stop with, or changes
   * the document and returns null to have that saved.
   */
  async function open<T>(pageId: string, userId: string, keep: KeepKind, name: string, change: (body: PageHandle["doc"]) => T | null, changed: T): Promise<T | Refusal> {
    const socket = new PageSocket(url, { delay: 250, minDelay: 250, maxDelay: 2_000 });
    try {
      const token = issueToken({ sub: userId, name }, { secret, page: pageId, keep, lifetimeS: Math.max(60, Math.ceil((2 * timeoutMs) / 1000)) });
      const handle = socket.open(pageId, token);
      if (!(await settle(handle, () => handle.status === "open", timeoutMs))) {
        return { outcome: "refused", reason: handle.reason ?? (handle.status === "connecting" ? "the page service didn't answer" : handle.status) };
      }
      if (handle.readOnly) return { outcome: "refused", reason: "you can only view it now" };
      const stop = change(handle.doc);
      if (stop !== null) return stop;
      if (!(await settle(handle, () => handle.saved, timeoutMs))) return { outcome: "refused", reason: handle.reason ?? "the page service didn't save it" };
      return changed;
    } catch (error) {
      return { outcome: "refused", reason: (error as Error).message };
    } finally {
      socket.destroy();
    }
  }

  return {
    replace: ({ pageId, userId, expected, doc, hash }) =>
      open<Replaced>(
        pageId,
        userId,
        "import",
        IMPORT_NAME,
        (body) => {
          const now = bodyHashOf(yDocToDoc(body).toJSON());
          if (now === hash) return { outcome: "same" };
          if (expected === null || now !== expected) return { outcome: "edited" };
          replaceBody(body, doc, "import", "content");
          return null;
        },
        { outcome: "replaced" },
      ),
    restore: ({ pageId, userId, doc, by }) =>
      open<Restored>(
        pageId,
        userId,
        "restore",
        RESTORE_NAME,
        (body) => {
          if (yDocToDoc(body).eq(parseDoc(doc))) return { outcome: "same" };
          replaceBody(body, doc, "restore", by);
          return null;
        },
        { outcome: "restored" },
      ),
  };
}
