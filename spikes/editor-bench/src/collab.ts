import { HocuspocusProvider } from "@hocuspocus/provider";
import type { Editor } from "@tiptap/core";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import * as Y from "yjs";
import { mountEditor } from "@workspace/editor/tiptap";

export type CollabParams = { room: string; user: string; ws: string };

export const DEFAULT_WS = "ws://127.0.0.1:4318";

/** Validate collab parameters from the URL. Room and user names are restricted so they can't inject markup. */
export function parseCollab(q: URLSearchParams): CollabParams {
  const room = q.get("room") ?? "";
  const user = q.get("user") ?? "";
  const ws = q.get("ws") ?? DEFAULT_WS;
  if (!/^[a-z0-9-]{1,64}$/.test(room)) throw new Error("room must be 1-64 lowercase letters, digits or hyphens");
  if (!/^[A-Za-z0-9 ]{1,32}$/.test(user) || user.trim() === "") {
    throw new Error("user must be 1-32 letters, digits or spaces, not only spaces");
  }
  let url: URL;
  try {
    url = new URL(ws);
  } catch {
    throw new Error("ws must be a ws:// or wss:// URL");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("ws must be a ws:// or wss:// URL");
  return { room, user, ws };
}

const PALETTE = ["#2f6fdf", "#d9480f", "#2b8a3e", "#ae3ec9", "#e67700", "#0c8599", "#c2255c", "#5c940d"];

/** A stable caret color per user name. */
export function colorFor(user: string): string {
  let h = 0;
  for (const ch of user) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return PALETTE[h % PALETTE.length] as string;
}

export type ProviderLike = Pick<HocuspocusProvider, "document" | "isSynced" | "on" | "setAwarenessField" | "destroy" | "awareness">;
export type MakeProvider = (opts: { url: string; name: string; document: Y.Doc }) => ProviderLike;

const defaultProvider: MakeProvider = (opts) => new HocuspocusProvider(opts);

/** Connect to a room, wait for the first sync, then mount TipTap with other users' carets. */
export async function mountCollab(
  element: HTMLElement,
  params: CollabParams,
  makeProvider: MakeProvider = defaultProvider,
  timeoutMs = 10_000,
): Promise<{ editor: Editor; provider: ProviderLike }> {
  const provider = makeProvider({ url: params.ws, name: params.room, document: new Y.Doc() });
  try {
    await new Promise<void>((resolve, reject) => {
      if (provider.isSynced) return resolve();
      const timer = setTimeout(() => reject(new Error(`could not sync room "${params.room}" within ${timeoutMs} ms`)), timeoutMs);
      provider.on("synced", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const user = { name: params.user, color: colorFor(params.user) };
    provider.setAwarenessField("user", user);
    const editor = mountEditor({
      element,
      ydoc: provider.document,
      extensions: [CollaborationCaret.configure({ provider, user })],
    });
    return { editor, provider };
  } catch (error) {
    provider.destroy();
    throw error;
  }
}
