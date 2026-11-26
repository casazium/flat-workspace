import { editingExtensions, mountEditor, RefStore } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import type { Connect, PageConnection } from "./connection.ts";
import { MentionMenu } from "./MentionMenu.tsx";
import { SlashMenu } from "./SlashMenu.tsx";

type Editor = ReturnType<typeof mountEditor>;

/**
 * One page's body (M1 plan, PR 5): connects through apps/sync, mounts the editor once the body has synced, and shows
 * whether every edit is stored. "Saved" comes from the server's persisted acknowledgement, not from the send.
 */
export type EditorState = "connecting" | "saving" | "saved" | "no-access" | "rejected" | "signed-out" | "invalid";

export const STATE_LABEL: Record<EditorState, string> = {
  connecting: "Connecting…",
  saving: "Saving…",
  saved: "Saved",
  "no-access": "You don't have access to this page.",
  rejected: "The server refused an edit. Reload the page to continue.",
  "signed-out": "Your session has ended. Sign in again to keep editing.",
  invalid: "This page's content can't be shown.",
};

/** A token expiring mid-session closes the socket; reopen with a new one, but don't loop if every reopen fails. */
export const MAX_REOPENS = 3;

function stateOf(connection: PageConnection): EditorState {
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
      return "connecting";
  }
}

export type PageEditorProps = { pageId: string; connect: Connect; refs?: RefStore; openPage?: (pageId: string) => void };

const NO_REFS = new RefStore();

export function PageEditor({ pageId, connect, refs = NO_REFS, openPage = () => {} }: PageEditorProps) {
  // Read through a ref, so a new navigate function on each render doesn't remount the editor.
  const opener = useRef(openPage);
  opener.current = openPage;
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<EditorState>("connecting");
  const [editor, setEditor] = useState<Editor | null>(null);

  useEffect(() => {
    const doc = new Y.Doc();
    let connection = connect(pageId, doc);
    let editor: Editor | null = null;
    const show = (next: Editor | null) => {
      editor = next;
      setEditor(next);
    };
    let disposed = false;
    let reopens = 0;
    let off = () => {};

    const update = () => {
      if (disposed) return;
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
        if (editor === null && host.current !== null) {
          try {
            show(mountEditor({ element: host.current, ydoc: doc, extensions: editingExtensions({ refs, openPage: (id) => opener.current(id) }) }));
          } catch {
            // The body failed validation: never load it, and stop syncing it.
            disposed = true;
            off();
            connection.close();
            setState("invalid");
            return;
          }
        }
      }
      const next = stateOf(connection);
      if (next === "no-access" && editor !== null) {
        editor.destroy();
        show(null);
      }
      editor?.setEditable(next === "saved" || next === "saving" || next === "connecting");
      setState(next);
    };

    off = connection.onChange(update);
    update();
    return () => {
      disposed = true;
      off();
      connection.close();
      editor?.destroy();
      setEditor(null);
      doc.destroy();
    };
  }, [pageId, connect, refs]);

  const problem = state === "no-access" || state === "rejected" || state === "signed-out" || state === "invalid";
  return (
    <section className="editor-pane">
      <p className={problem ? "save-state problem" : "save-state"} role="status" aria-live="polite" data-state={state}>
        {STATE_LABEL[state]}
      </p>
      <div ref={host} className="editor" hidden={state === "no-access" || state === "invalid"} />
      {editor === null ? null : (
        <>
          <SlashMenu editor={editor} refs={refs} />
          <MentionMenu editor={editor} />
        </>
      )}
    </section>
  );
}
