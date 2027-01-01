import { Editor, type AnyExtension } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { BODY, yDocToDoc } from "../index.ts";
import type * as Y from "yjs";
import { schemaExtensions } from "./extensions.ts";

export type MountOptions = {
  element: HTMLElement;
  ydoc: Y.Doc;
  editable?: boolean;
  /** Called after validation passes and before the editor is built; the benchmark times phases with it. */
  onValidated?: () => void;
  /** Extra behavior on top of our schema, such as collaboration carets. Must not add nodes or marks. */
  extensions?: AnyExtension[];
};

/**
 * Mount TipTap on a page body. The body is validated first (yDocToDoc throws DocumentError),
 * because Yjs content can come from any client and the editor must never load an invalid document.
 */
export function mountEditor({ element, ydoc, editable = true, onValidated, extensions = [] }: MountOptions): Editor {
  if (!element?.isConnected) throw new Error("mountEditor: element must be attached to the document");
  const schemaNames = new Set(schemaExtensions().map((e) => e.name));
  for (const extra of extensions) {
    if (extra.type !== "extension" || schemaNames.has(extra.name)) {
      throw new Error(`mountEditor: extension "${extra.name}" would change the document schema`);
    }
  }
  // A table two people just changed at once may be uneven until the page service mends it (decision 0205).
  yDocToDoc(ydoc, { unevenTables: true });
  onValidated?.();
  return new Editor({
    element,
    editable,
    extensions: [...schemaExtensions(), Collaboration.configure({ document: ydoc, field: BODY }), ...extensions],
  });
}
