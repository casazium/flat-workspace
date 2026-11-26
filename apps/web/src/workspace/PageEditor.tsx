import { editingExtensions, mountEditor, RefStore } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { hasContent, isValidBody, paintPreview, type LocalCopy, type OpenLocal } from "../offline/local.ts";
import type { Connect, PageConnection } from "./connection.ts";
import { MentionMenu } from "./MentionMenu.tsx";
import { SlashMenu } from "./SlashMenu.tsx";

type Editor = ReturnType<typeof mountEditor>;

/**
 * One page's body (M1 plan, steps 5 and 8). With a local copy, the page opens at once from it: a static first paint,
 * then the editor, while apps/sync catches up; edits made offline wait in the copy. Without one, the editor mounts
 * once the server's body has synced. "Saved" always comes from the server's persisted acknowledgement.
 */
export type EditorState = "connecting" | "offline" | "saving" | "saved" | "no-access" | "rejected" | "signed-out" | "invalid";

export const STATE_LABEL: Record<EditorState, string> = {
  connecting: "Connecting…",
  offline: "Offline. Your edits are kept on this device and sync when you reconnect.",
  saving: "Saving…",
  saved: "Saved",
  "no-access": "You don't have access to this page.",
  rejected: "The server refused an edit. Reload the page to continue.",
  "signed-out": "Your session has ended. Sign in again to keep editing.",
  invalid: "This page's content can't be shown.",
};

/** A token expiring mid-session closes the socket; reopen with a new one, but don't loop if every reopen fails. */
export const MAX_REOPENS = 3;

function stateOf(connection: PageConnection, online: boolean, local: boolean): EditorState {
  switch (connection.status) {
    case "open":
      return connection.saved ? "saved" : "saving";
    case "denied":
    case "revoked":
      return "no-access";
    case "rejected":
      return "rejected";
    case "expired":
      return "signed-out";
    default:
      return local && !online ? "offline" : "connecting";
  }
}

/** The local copy to use for this page: its name (by user, schema and page) and how to open it. */
export type LocalOption = { name: string; open: OpenLocal };

export type PageEditorProps = { pageId: string; connect: Connect; refs?: RefStore; openPage?: (pageId: string) => void; local?: LocalOption };

const NO_REFS = new RefStore();
const isOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;

export function PageEditor({ pageId, connect, refs = NO_REFS, openPage = () => {}, local }: PageEditorProps) {
  // Read through a ref, so a new navigate function on each render doesn't remount the editor.
  const opener = useRef(openPage);
  opener.current = openPage;
  const host = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<EditorState>("connecting");
  const [editor, setEditor] = useState<Editor | null>(null);
  const localName = local?.name;
  const openLocal = local?.open;

  useEffect(() => {
    let doc = new Y.Doc();
    let copy: LocalCopy | null = null;
    let connection: PageConnection | null = null;
    let editor: Editor | null = null;
    let disposed = false;
    let reopens = 0;
    let off = () => {};

    const show = (next: Editor | null) => {
      editor = next;
      setEditor(next);
    };
    const clearPreview = () => preview.current?.replaceChildren();
    const mount = (): boolean => {
      if (editor !== null || host.current === null) return true;
      try {
        show(mountEditor({ element: host.current, ydoc: doc, extensions: editingExtensions({ refs, openPage: (id) => opener.current(id) }) }));
        clearPreview();
        return true;
      } catch {
        // The body failed validation: never load it, stop syncing it, and drop any local copy of it.
        disposed = true;
        off();
        connection?.close();
        void copy?.clear();
        clearPreview();
        setState("invalid");
        return false;
      }
    };

    const update = () => {
      if (disposed || connection === null) return;
      if (connection.status === "expired" && reopens < MAX_REOPENS) {
        reopens++;
        off();
        connection = connect(pageId, doc);
        off = connection.onChange(update);
        setState("connecting");
        return;
      }
      if (connection.status === "open") {
        reopens = 0;
        if (!mount()) return;
      }
      const next = stateOf(connection, isOnline(), copy !== null);
      if (next === "no-access") {
        // Access is gone: so is what this device kept of the page.
        editor?.destroy();
        show(null);
        clearPreview();
        void copy?.clear();
      }
      editor?.setEditable(next !== "rejected" && next !== "signed-out");
      setState(next);
    };
    const onNetwork = () => update();
    addEventListener("online", onNetwork);
    addEventListener("offline", onNetwork);

    const start = () => {
      connection = connect(pageId, doc);
      off = connection.onChange(update);
      update();
    };

    if (localName === undefined || openLocal === undefined) start();
    else
      void (async () => {
        copy = await openLocal(localName, doc);
        if (disposed) return void copy?.destroy();
        if (copy !== null && !isValidBody(doc)) {
          // A local copy that fails validation is deleted, never mounted; the server's body replaces it.
          await copy.clear();
          doc.destroy();
          doc = new Y.Doc();
          copy = await openLocal(localName, doc);
          if (disposed) return void copy?.destroy();
        }
        if (copy !== null && hasContent(doc)) {
          // Open at once: paint the stored body now, mount the editor on the next frame.
          if (preview.current !== null) paintPreview(preview.current, doc);
          requestAnimationFrame(() => {
            if (!disposed) mount();
          });
        }
        start();
      })();

    return () => {
      disposed = true;
      off();
      removeEventListener("online", onNetwork);
      removeEventListener("offline", onNetwork);
      connection?.close();
      editor?.destroy();
      setEditor(null);
      const closing = copy;
      const closed = doc;
      void (closing === null ? Promise.resolve() : closing.destroy()).finally(() => closed.destroy());
    };
  }, [pageId, connect, refs, localName, openLocal]);

  const problem = state === "no-access" || state === "rejected" || state === "signed-out" || state === "invalid";
  return (
    <section className="editor-pane">
      <p className={problem ? "save-state problem" : state === "offline" ? "save-state offline" : "save-state"} role="status" aria-live="polite" data-state={state}>
        {STATE_LABEL[state]}
      </p>
      <div ref={host} className="editor" hidden={state === "no-access" || state === "invalid"} />
      <div ref={preview} className="editor preview" aria-hidden="true" hidden={state === "no-access" || state === "invalid"} />
      {editor === null ? null : (
        <>
          <SlashMenu editor={editor} refs={refs} />
          <MentionMenu editor={editor} />
        </>
      )}
    </section>
  );
}
