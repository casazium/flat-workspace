import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { jsonToYDoc } from "../index.ts";
import { editingExtensions, type EditingOptions } from "./editing.ts";
import { mountEditor } from "./mount.ts";

/** Test setup: an editor with every editing extension on a body built from JSON blocks. */
export type Mounted = { editor: Editor; ydoc: ReturnType<typeof jsonToYDoc> };
const mounted: Editor[] = [];

export function mountBlocks(content: object[], { editable = true, editing = {} }: { editable?: boolean; editing?: EditingOptions } = {}): Mounted {
  const ydoc = jsonToYDoc({ type: "doc", content });
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc, editable, extensions: editingExtensions(editing) });
  mounted.push(editor);
  return { editor, ydoc };
}

export function unmountAll(): void {
  for (const e of mounted.splice(0)) e.destroy();
  document.body.innerHTML = "";
}

/** Puts the cursor at the end of the first textblock whose text is `text` (or the first empty one, for ""). */
export function cursorIn(editor: Editor, text: string): void {
  let target = -1;
  editor.state.doc.descendants((node, pos) => {
    if (target === -1 && node.isTextblock && node.textContent === text) target = pos + 1 + node.content.size;
    return target === -1;
  });
  if (target === -1) throw new Error(`no block with text ${JSON.stringify(text)}`);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, target)));
}

export const p = (text: string, id: string) => ({ type: "paragraph", attrs: { id }, content: text === "" ? [] : [{ type: "text", text }] });
