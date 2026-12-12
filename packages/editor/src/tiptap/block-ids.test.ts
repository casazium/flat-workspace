// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { jsonToYDoc, yDocToDoc } from "../index.ts";
import { BlockIds, mayAddBlocks, newBlockId } from "./block-ids.ts";
import { mountEditor } from "./mount.ts";
import { MarkdownShortcuts } from "./shortcuts.ts";
import { blockIds, typeText } from "./testing.ts";

const para = (text: string, id: string | null) => ({ type: "paragraph", attrs: { id }, content: text === "" ? [] : [{ type: "text", text }] });
const editors: Editor[] = [];
function mount(content: object[], { editable = true, generate }: { editable?: boolean; generate?: () => string } = {}): { editor: Editor; ydoc: Y.Doc } {
  const ydoc = jsonToYDoc({ type: "doc", content });
  const element = document.createElement("div");
  document.body.append(element);
  const ids = generate === undefined ? BlockIds : BlockIds.configure({ generate });
  const editor = mountEditor({ element, ydoc, editable, extensions: [ids, MarkdownShortcuts] });
  editors.push(editor);
  return { editor, ydoc };
}
const at = (editor: Editor, pos: number) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

describe("positive", () => {
  it("gives the new block a fresh id when Enter splits one, and the stored body stays valid", () => {
    const { editor, ydoc } = mount([para("hello world", "b_a")]);
    at(editor, 6);
    editor.commands.splitBlock();
    const ids = blockIds(editor);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe("b_a");
    expect(ids[1]).toMatch(/^b_[A-Za-z0-9_-]{16}$/);
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });

  it("keeps the original's id when a copy is pasted before it", () => {
    const { editor } = mount([para("first", "b_1"), para("second", "b_2")]);
    editor.commands.insertContentAt(0, para("copy of second", "b_2"));
    const ids = blockIds(editor);
    expect(ids[2]).toBe("b_2");
    expect(ids[0]).not.toBe("b_2");
    expect(new Set(ids).size).toBe(3);
    expect(editor.state.doc.child(2).textContent).toBe("second");
  });

  it("gives ids to the blocks a shortcut creates", () => {
    const { editor } = mount([para("", "b_p")]);
    at(editor, 1);
    typeText(editor, "- item");
    const list = editor.state.doc.child(0);
    expect(list.type.name).toBe("bulletList");
    expect(list.attrs["id"]).toMatch(/^b_/);
    expect(list.child(0).attrs["id"]).toMatch(/^b_/);
    expect(new Set(blockIds(editor)).size).toBe(blockIds(editor).length);
  });
});

describe("negative", () => {
  it("doesn't touch ids while typing inside a block that has one, or in a read-only editor", () => {
    const { editor } = mount([para("", "b_has"), para("", null)]);
    at(editor, 1);
    typeText(editor, "plain words");
    expect(blockIds(editor)).toEqual(["b_has", null]);
    const { editor: readOnly } = mount([para("x", "b_r"), para("y", "b_r2")], { editable: false });
    readOnly.commands.insertContentAt(0, para("dup", "b_r"));
    // A viewer never writes ids: the duplicate the command made is left for an editor to fix.
    expect(blockIds(readOnly).filter((id) => id === "b_r")).toHaveLength(2);
  });

  it("ignores remote changes: a transaction from the sync plugin is not scanned", () => {
    const { editor } = mount([para("a", "b_a")]);
    const local = editor.state.tr.insert(0, editor.schema.nodes["paragraph"]!.create({ id: null }));
    expect(mayAddBlocks(local)).toBe(true);
    const remote = editor.state.tr.insert(0, editor.schema.nodes["paragraph"]!.create({ id: null }));
    const syncKey = editor.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith("y-sync"))!;
    remote.setMeta(syncKey, { isChangeOrigin: true });
    expect(mayAddBlocks(remote)).toBe(false);
    editor.view.dispatch(remote);
    expect(blockIds(editor)[0]).toBeNull();
  });

  it("doesn't scan a transaction that changes nothing", () => {
    const { editor } = mount([para("a", "b_a")]);
    expect(mayAddBlocks(editor.state.tr)).toBe(false);
  });
});

describe("edge cases", () => {
  it("never hands out an id already in the document, even if the generator repeats one", () => {
    const queue = ["b_taken", "b_taken", "b_fresh"];
    const { editor } = mount([para("taken", "b_taken"), para("ab", "b_split")], { generate: () => queue.shift() ?? newBlockId() });
    at(editor, 9);
    editor.commands.splitBlock();
    expect(blockIds(editor)).toEqual(["b_taken", "b_split", "b_fresh"]);
  });

  it("gives an id to the block typed in when it has none, as a new page's first paragraph, and to every other then", () => {
    const { editor, ydoc } = mount([para("", null), para("other", null)]);
    at(editor, 1);
    typeText(editor, "first words");
    const ids = blockIds(editor);
    expect(ids.every((id) => id !== null)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(() => yDocToDoc(ydoc)).not.toThrow();
    // A remote edit, and a transaction that changes nothing, never count.
    const fresh = mount([para("", null)]).editor;
    const remote = fresh.state.tr.insertText("x", 1);
    const syncKey = fresh.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith("y-sync"))!;
    remote.setMeta(syncKey, { isChangeOrigin: true });
    fresh.view.dispatch(remote);
    expect(blockIds(fresh)).toEqual([null]);
  });

  it("finds the block without an id after several steps, and after a deletion at the end of the page", () => {
    const { editor } = mount([para("abc", "b_a"), para("def", null)]);
    const tr = editor.state.tr.insertText("1", 1).insertText("2", 7);
    editor.view.dispatch(tr);
    expect(blockIds(editor)[1]).not.toBeNull();
    const { editor: end } = mount([para("abc", "b_x"), para("def", null)]);
    end.view.dispatch(end.state.tr.delete(end.state.doc.content.size - 2, end.state.doc.content.size - 1));
    expect(blockIds(end)[1]).not.toBeNull();
  });

  it("fills every missing id at once when a body with no ids is first edited", () => {
    const { editor, ydoc } = mount([para("one", null), para("two", null), para("three", null)]);
    at(editor, 4);
    editor.commands.splitBlock();
    const ids = blockIds(editor);
    expect(ids).toHaveLength(4);
    expect(ids.every((id) => id !== null)).toBe(true);
    expect(new Set(ids).size).toBe(4);
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });

  it("makes ids of the documented shape, different each time", () => {
    const made = new Set(Array.from({ length: 1000 }, newBlockId));
    expect(made.size).toBe(1000);
    for (const id of made) expect(id).toMatch(/^b_[A-Za-z0-9_-]{16}$/);
  });
});
