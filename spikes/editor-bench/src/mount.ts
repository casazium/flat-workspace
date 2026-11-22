import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { BODY, yDocToDoc } from "@workspace/editor";
import type * as Y from "yjs";
import { schemaExtensions } from "./extensions.ts";

export type MountOptions = {
  element: HTMLElement;
  ydoc: Y.Doc;
  editable?: boolean;
  /** Called after validation passes and before the editor is built; the benchmark times phases with it. */
  onValidated?: () => void;
};

/**
 * Mount TipTap on a page body. The body is validated first (yDocToDoc throws DocumentError),
 * because Yjs content can come from any client and the editor must never load an invalid document.
 */
export function mountEditor({ element, ydoc, editable = true, onValidated }: MountOptions): Editor {
  if (!element?.isConnected) throw new Error("mountEditor: element must be attached to the document");
  yDocToDoc(ydoc);
  onValidated?.();
  return new Editor({
    element,
    editable,
    extensions: [...schemaExtensions(), Collaboration.configure({ document: ydoc, field: BODY })],
  });
}
