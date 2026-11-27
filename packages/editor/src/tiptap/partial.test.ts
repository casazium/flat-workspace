// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { jsonToYDoc, yDocToDoc } from "../index.ts";
import { editingExtensions } from "./editing.ts";
import { mountEditor } from "./mount.ts";
import { dormantCount, initialState, partialKey, wakeBlocks } from "./partial.ts";
import { press, typeText } from "./testing.ts";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
const para = (i: number) => ({ type: "paragraph", attrs: { id: `b_${i}` }, content: [{ type: "text", text: `block ${i}` }] });
function mount(blocks: object[], budget = 3, partial: boolean = true) {
  const element = document.createElement("div");
  document.body.append(element);
  const ydoc = jsonToYDoc({ type: "doc", content: blocks });
  const editor = mountEditor({ element, ydoc, extensions: editingExtensions(partial ? { partial: { budget } } : { partial: false }) });
  editors.push(editor);
  return { editor, ydoc };
}
const many = (n: number) => Array.from({ length: n }, (_, i) => para(i));
const top = (editor: Editor) => [...editor.view.dom.children].map((c) => (c.classList.contains("dormant") ? `~${c.textContent}` : c.textContent));
const startOf = (editor: Editor, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += editor.state.doc.child(i).nodeSize;
  return pos;
};

describe("positive", () => {
  it("renders blocks past the budget as dormant text, and the rest in full", () => {
    const { editor } = mount(many(8), 3);
    expect(top(editor)).toEqual(["block 0", "block 1", "block 2", "~block 3", "~block 4", "~block 5", "~block 6", "~block 7"]);
    expect(dormantCount(editor.view)).toBe(5);
    expect(editor.view.dom.querySelector(".dormant")!.getAttribute("data-id")).toBe("b_3");
  });

  it("wakes blocks that come into view, rendering them in full", () => {
    const { editor } = mount(many(8), 3);
    wakeBlocks(editor.view, [startOf(editor, 6)]);
    expect(top(editor)[6]).toBe("block 6");
    expect(editor.view.dom.children[6]!.tagName).toBe("P");
    expect(dormantCount(editor.view)).toBe(4);
  });

  it("wakes the block the cursor moves into, and its neighbours, so typing lands in real content", () => {
    const { editor, ydoc } = mount(many(10), 2);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, startOf(editor, 6) + 1)));
    expect(top(editor).slice(4, 9)).toEqual(["block 4", "block 5", "block 6", "block 7", "block 8"]);
    typeText(editor, "typed ");
    press(editor, "Enter");
    expect(yDocToDoc(ydoc).child(6).textContent).toBe("typed ");
    expect(yDocToDoc(ydoc).childCount).toBe(11);
  });
});

describe("negative", () => {
  it("renders a page within the budget entirely, as before, and with partial mounting off", () => {
    const short = mount(many(3), 3);
    expect(dormantCount(short.editor.view)).toBe(0);
    expect(initialState(short.editor.state.doc, 3).active).toBe(false);
    const off = mount(many(20), 3, false);
    expect(dormantCount(off.editor.view)).toBe(0);
  });

  it("never changes the document or its ids by waking or sleeping", () => {
    const { editor, ydoc } = mount(many(8), 2);
    const before = JSON.stringify(yDocToDoc(ydoc).toJSON());
    wakeBlocks(editor.view, [startOf(editor, 5), startOf(editor, 7)]);
    expect(JSON.stringify(yDocToDoc(ydoc).toJSON())).toBe(before);
    expect(editor.state.doc.textContent).toContain("block 7");
  });
});

describe("edge cases", () => {
  it("shows a remote edit to a dormant block as its new text, keeping it and its neighbours dormant", () => {
    const { editor, ydoc } = mount(many(8), 2);
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(ydoc));
    const target = remote.getXmlFragment("body").get(6) as Y.XmlElement;
    (target.get(0) as Y.XmlText).insert(0, "edited ");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(ydoc)));
    // The binding replaces an edited block whole; its id, and so its dormancy, carry over.
    expect(top(editor)[6]).toBe("~edited block 6");
    expect(top(editor)[5]).toBe("~block 5");
    expect(top(editor)[7]).toBe("~block 7");
  });

  it("keeps awake blocks awake when blocks are inserted above them", () => {
    const { editor } = mount(many(8), 2);
    wakeBlocks(editor.view, [startOf(editor, 6)]);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
    press(editor, "Enter");
    typeText(editor, "new");
    expect(top(editor)[7]).toBe("block 6");
  });

  it("keeps a short page fully rendered as it grows past the budget", () => {
    const { editor } = mount(many(3), 3);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, startOf(editor, 2) + 1)));
    for (let i = 0; i < 4; i++) press(editor, "Enter");
    expect(editor.state.doc.childCount).toBe(7);
    expect(dormantCount(editor.view)).toBe(0);
  });

  it("ignores wake requests outside the page, for awake blocks, and for blocks without an id", () => {
    const noId = { type: "paragraph", content: [{ type: "text", text: "no id" }] };
    const { editor } = mount([...many(6), noId, para(7)], 2);
    // Blocks 0 and 1 are the budget, 2 wakes with the cursor at the top; the id-less block never sleeps; 3, 4, 5 and 7 do.
    expect(top(editor).slice(5)).toEqual(["~block 5", "no id", "~block 7"]);
    const before = partialKey.getState(editor.state)!.dormant;
    wakeBlocks(editor.view, [-1, editor.state.doc.content.size + 5, startOf(editor, 0), startOf(editor, 6)]);
    expect(partialKey.getState(editor.state)!.dormant).toBe(before);
    expect(dormantCount(editor.view)).toBe(4);
    // The wake mark lasts one transaction: the next one leaves no decorations behind.
    wakeBlocks(editor.view, [startOf(editor, 7)]);
    expect(partialKey.getState(editor.state)!.waking.find().length).toBe(1);
    editor.view.dispatch(editor.state.tr);
    expect(partialKey.getState(editor.state)!.waking.find().length).toBe(0);
    expect(top(editor)[7]).toBe("block 7");
  });

  it("selects all and copies the whole page, dormant blocks included", () => {
    const { editor } = mount(many(12), 2);
    editor.commands.selectAll();
    const slice = editor.state.selection.content();
    expect(slice.content.textBetween(0, slice.content.size, "\n")).toContain("block 11");
    expect(dormantCount(editor.view)).toBe(0);
  });

  it("shows a dormant to-do, table or quote as its text, and their own views once awake", () => {
    const todo = { type: "todo", attrs: { id: "b_t", checked: true }, content: [{ type: "paragraph", attrs: { id: "b_tp" }, content: [{ type: "text", text: "task" }] }] };
    const table = { type: "table", attrs: { id: "b_tb" }, content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph", attrs: { id: "b_c1" }, content: [{ type: "text", text: "a" }] }] }, { type: "tableCell", content: [{ type: "paragraph", attrs: { id: "b_c2" }, content: [{ type: "text", text: "b" }] }] }] }] };
    // Blocks 0 and 1 are the budget, and 2 to 4 are awake as neighbours of the cursor at the top.
    const { editor } = mount([para(0), para(1), para(2), para(3), para(4), todo, table], 2);
    expect(top(editor).slice(5)).toEqual(["~task", "~a\nb"]);
    wakeBlocks(editor.view, [startOf(editor, 5), startOf(editor, 6)]);
    expect(editor.view.dom.querySelector('[data-type="todo"] input[type="checkbox"]')).not.toBeNull();
    expect(editor.view.dom.querySelector("table")).not.toBeNull();
  });
});
