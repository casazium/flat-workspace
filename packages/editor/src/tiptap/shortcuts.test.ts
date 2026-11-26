// @vitest-environment happy-dom
import type { Editor, JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { jsonToYDoc, yDocToDoc } from "../index.ts";
import { BlockIds } from "./block-ids.ts";
import { mountEditor } from "./mount.ts";
import { MarkdownShortcuts } from "./shortcuts.ts";
import { typeText } from "./testing.ts";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

/** A one-paragraph page; types `text` at its start and returns the editor and its document. */
function typed(text: string, existing = ""): { editor: Editor; doc: JSONContent[]; valid: () => void } {
  const ydoc = jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_p" }, content: existing ? [{ type: "text", text: existing }] : [] }] });
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc, extensions: [BlockIds, MarkdownShortcuts] });
  editors.push(editor);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
  typeText(editor, text);
  return { editor, doc: editor.getJSON().content!, valid: () => void yDocToDoc(ydoc) };
}
const textOf = (node: JSONContent | undefined): string => (node?.text ?? "") + (node?.content ?? []).map(textOf).join("");

describe("positive", () => {
  it.each([
    ["# Title", "heading", { level: 1 }],
    ["## Title", "heading", { level: 2 }],
    ["### Title", "heading", { level: 3 }],
    ["``` Title", "code", { language: null }],
    ["```ts Title", "code", { language: "ts" }],
  ])("turns %j into a %s", (input, type, attrs) => {
    const { doc, valid } = typed(input);
    expect(doc).toHaveLength(1);
    expect(doc[0]!.type).toBe(type);
    expect(doc[0]!.attrs).toMatchObject(attrs);
    expect(textOf(doc[0])).toBe("Title");
    valid();
  });

  it.each([
    ["- item", "bulletList", {}],
    ["* item", "bulletList", {}],
    ["+ item", "bulletList", {}],
    ["1. item", "orderedList", { start: 1 }],
    ["7. item", "orderedList", { start: 7 }],
    ["> item", "quote", {}],
    ["[] item", "todo", { checked: false }],
    ["[ ] item", "todo", { checked: false }],
    ["[x] item", "todo", { checked: true }],
    ["[X] item", "todo", { checked: true }],
  ])("wraps the paragraph for %j in a %s", (input, type, attrs) => {
    const { doc, valid } = typed(input);
    expect(doc).toHaveLength(1);
    expect(doc[0]!.type).toBe(type);
    expect(doc[0]!.attrs).toMatchObject(attrs);
    expect(textOf(doc[0])).toBe("item");
    valid();
  });

  it("turns --- into a divider followed by a paragraph, with the cursor in it", () => {
    const { editor, doc, valid } = typed("---after");
    expect(doc.map((n) => n.type)).toEqual(["divider", "paragraph"]);
    expect(textOf(doc[1])).toBe("after");
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    valid();
  });
});

describe("negative", () => {
  it.each(["#### Title", "#Title", "-item", "1.item", "[y] item", "x - item", ">item", "``Title", "a---"])("leaves %j as plain text", (input) => {
    const { doc } = typed(input);
    expect(doc).toHaveLength(1);
    expect(doc[0]!.type).toBe("paragraph");
    expect(textOf(doc[0])).toBe(input);
  });

  it("doesn't make a divider in a paragraph that already holds text", () => {
    const { doc } = typed("---", " tail");
    expect(doc.map((n) => n.type)).toEqual(["paragraph"]);
    expect(textOf(doc[0])).toBe("--- tail");
  });
});

describe("edge cases", () => {
  it("rejects a language name with spaces or over 40 characters", () => {
    expect(typed("```" + "a".repeat(41) + " x").doc[0]!.type).toBe("paragraph");
    expect(typed("```" + "a".repeat(40) + " x").doc[0]!.attrs).toMatchObject({ language: "a".repeat(40) });
  });

  it("joins a numbered item to the list above when it continues the count", () => {
    const { editor } = typed("1. one");
    editor.commands.insertContentAt(editor.state.doc.content.size, { type: "paragraph" });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, editor.state.doc.content.size - 1)));
    typeText(editor, "2. two");
    const doc = editor.getJSON().content!;
    expect(doc.map((n) => n.type)).toEqual(["orderedList"]);
    expect(doc[0]!.content).toHaveLength(2);
  });

  it("keeps ids unique after many shortcuts in a row", () => {
    const { editor, valid } = typed("# a");
    for (const prefix of ["- ", "> ", "[] ", "1. "]) {
      editor.commands.insertContentAt(editor.state.doc.content.size, { type: "paragraph" });
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, editor.state.doc.content.size - 1)));
      typeText(editor, `${prefix}x`);
    }
    expect(editor.getJSON().content!.map((n) => n.type)).toEqual(["heading", "bulletList", "quote", "todo", "orderedList"]);
    valid();
  });
});
