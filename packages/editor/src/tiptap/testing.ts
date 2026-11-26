import type { Editor } from "@tiptap/core";

/** Types text as a person would: each character goes through the input-rule hook first, as in a browser. */
export function typeText(editor: Editor, text: string): void {
  for (const ch of text) {
    const view = editor.view;
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)));
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

/** Every block id in the editor's document, in document order. */
export function blockIds(editor: Editor): Array<string | null> {
  const ids: Array<string | null> = [];
  editor.state.doc.descendants((node) => {
    if (node.type.spec.attrs !== undefined && "id" in node.type.spec.attrs) ids.push(node.attrs["id"] as string | null);
    return true;
  });
  return ids;
}
