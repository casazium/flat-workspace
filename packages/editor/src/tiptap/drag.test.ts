// @vitest-environment happy-dom
import { NodeSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { yDocToDoc } from "../index.ts";
import { handleOf, moveBlock, startDrag, topBlockAt } from "./drag.ts";
import { cursorIn, mountBlocks, p, unmountAll } from "./setup.ts";
import { press } from "./testing.ts";

afterEach(unmountAll);
const texts = (editor: ReturnType<typeof mountBlocks>["editor"]) => {
  const out: string[] = [];
  editor.state.doc.forEach((n) => out.push(n.textContent));
  return out;
};
function dragEvent(): DragEvent & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const event = new Event("dragstart") as DragEvent & { data: Map<string, string> };
  Object.defineProperty(event, "dataTransfer", { value: { clearData: () => data.clear(), setData: (k: string, v: string) => data.set(k, v), setDragImage: () => {}, effectAllowed: "" } });
  event.data = data;
  return event;
}

describe("positive", () => {
  it("moves the block holding the cursor up and down with Mod-Shift-arrows, keeping ids and the cursor", () => {
    const { editor, ydoc } = mountBlocks([p("one", "b_1"), p("two", "b_2"), p("three", "b_3")]);
    cursorIn(editor, "two");
    expect(press(editor, "Mod-Shift-ArrowUp")).toBe(true);
    expect(texts(editor)).toEqual(["two", "one", "three"]);
    expect(editor.state.selection.$from.parent.textContent).toBe("two");
    press(editor, "Mod-Shift-ArrowDown");
    press(editor, "Mod-Shift-ArrowDown");
    expect(texts(editor)).toEqual(["one", "three", "two"]);
    const ids: string[] = [];
    yDocToDoc(ydoc).forEach((n) => ids.push(n.attrs["id"] as string));
    expect(ids).toEqual(["b_1", "b_3", "b_2"]);
  });

  it("starts a drag of the whole block: selected, put on the clipboard and handed to ProseMirror to move", () => {
    const { editor } = mountBlocks([p("one", "b_1"), { type: "bulletList", attrs: { id: "b_l" }, content: [{ type: "listItem", attrs: { id: "b_i" }, content: [p("item", "b_ip")] }] }]);
    const listPos = editor.state.doc.child(0).nodeSize;
    const event = dragEvent();
    expect(startDrag(editor.view, listPos, event)).toBe(true);
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect((editor.state.selection as NodeSelection).node.type.name).toBe("bulletList");
    expect(editor.view.dragging?.move).toBe(true);
    expect(event.data.get("text/plain")).toContain("item");
    expect(event.data.get("text/html")).toContain("<ul");
  });

  it("finds the top-level block around any position", () => {
    const { editor } = mountBlocks([p("one", "b_1"), { type: "quote", attrs: { id: "b_q" }, content: [p("deep", "b_d")] }]);
    const quotePos = editor.state.doc.child(0).nodeSize;
    expect(topBlockAt(editor.view, 2)).toBe(0);
    expect(topBlockAt(editor.view, quotePos + 3)).toBe(quotePos);
    expect(topBlockAt(editor.view, quotePos)).toBe(quotePos);
  });
});

describe("negative", () => {
  it("doesn't move past the first or last block, or start a drag in a read-only editor", () => {
    const { editor } = mountBlocks([p("one", "b_1"), p("two", "b_2")]);
    cursorIn(editor, "one");
    expect(press(editor, "Mod-Shift-ArrowUp")).toBe(false);
    cursorIn(editor, "two");
    expect(press(editor, "Mod-Shift-ArrowDown")).toBe(false);
    editor.setEditable(false);
    expect(startDrag(editor.view, 0, dragEvent())).toBe(false);
  });

  it("finds no block outside the document", () => {
    const { editor } = mountBlocks([p("one", "b_1")]);
    expect(topBlockAt(editor.view, -1)).toBeNull();
    expect(topBlockAt(editor.view, editor.state.doc.content.size + 1)).toBeNull();
    expect(topBlockAt(editor.view, editor.state.doc.content.size)).toBeNull();
    expect(startDrag(editor.view, editor.state.doc.content.size, dragEvent())).toBe(false);
  });
});

describe("edge cases", () => {
  it("moves a selected block, such as a divider, and keeps it selected", () => {
    const { editor } = mountBlocks([p("one", "b_1"), { type: "divider", attrs: { id: "b_hr" } }]);
    const hrPos = editor.state.doc.child(0).nodeSize;
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, hrPos)));
    expect(moveBlock(editor, -1)).toBe(true);
    expect(editor.state.doc.child(0).type.name).toBe("divider");
    expect((editor.state.selection as NodeSelection).node.type.name).toBe("divider");
  });

  it("shows the handle beside a hovered block and hides it when read-only or off any block", () => {
    const { editor } = mountBlocks([p("one", "b_1")]);
    const handle = document.querySelector<HTMLElement>(".drag-handle")!;
    expect(handle.hidden).toBe(true);
    expect([handle.querySelectorAll("svg circle").length, handle.textContent, handle.getAttribute("aria-hidden")]).toEqual([6, "", "true"]);
    handleOf(editor.view)!.show(0);
    expect(handle.hidden).toBe(false);
    handleOf(editor.view)!.show(null);
    expect(handle.hidden).toBe(true);
    editor.setEditable(false);
    handleOf(editor.view)!.show(0);
    expect(handle.hidden).toBe(true);
    editor.view.dom.dispatchEvent(new MouseEvent("mouseleave"));
    editor.view.dom.dispatchEvent(new MouseEvent("mousemove", { clientX: 5, clientY: 5 }));
    expect(handle.hidden).toBe(true);
  });

  it("hides the handle after an edit, since the block under it may have moved", () => {
    const { editor } = mountBlocks([p("one", "b_1")]);
    const handle = document.querySelector<HTMLElement>(".drag-handle")!;
    handleOf(editor.view)!.show(0);
    expect(handle.hidden).toBe(false);
    editor.view.dispatch(editor.state.tr.setSelection(editor.state.selection));
    expect(handle.hidden).toBe(false);
    editor.commands.insertContentAt(1, "x");
    expect(handle.hidden).toBe(true);
  });

  it("cancels a drag from the handle when no block is under it", () => {
    mountBlocks([p("one", "b_1")]);
    const event = dragEvent();
    let prevented = false;
    Object.defineProperty(event, "preventDefault", { value: () => (prevented = true) });
    document.querySelector(".drag-handle")!.dispatchEvent(event);
    expect(prevented).toBe(true);
  });
});
