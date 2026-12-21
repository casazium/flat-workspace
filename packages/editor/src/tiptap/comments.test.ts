// @vitest-environment happy-dom
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { anchorsAt, jsonToYDoc, rangesOf, replaceBody, schema } from "../index.ts";
import { anchorFromSelection, Comments, commentsState, findBlock, MAX_QUOTE, placeThreads, setActiveThread, setThreads, threadAt, type ThreadAnchor } from "./comments.ts";
import { editingExtensions } from "./editing.ts";
import { mountEditor } from "./mount.ts";
import { typeText } from "./testing.ts";

const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const para = (id: string, text: string) => ({ type: "paragraph", attrs: { id }, content: text === "" ? [] : [{ type: "text", text }] });
const PAGE = [para("b_one", "The quick brown fox"), para("b_two", "jumps over the lazy dog")];

function mount(ydoc: Y.Doc, onSelect?: (id: string) => void) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc, extensions: [...editingExtensions({}), Comments.configure(onSelect === undefined ? {} : { onSelect })] });
  editors.push(editor);
  return editor;
}

/** Two devices on the same page, kept in step by hand. */
function pair() {
  const a = jsonToYDoc({ type: "doc", content: PAGE });
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const sync = () => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  };
  return { first: mount(a), second: mount(b), sync };
}

/** The position just before `text` in the editor's document. */
function at(editor: ReturnType<typeof mountEditor>, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found === -1 && node.isText && node.text!.includes(text)) found = pos + node.text!.indexOf(text);
    return found === -1;
  });
  if (found === -1) throw new Error(`no "${text}"`);
  return found;
}

function threadOn(editor: ReturnType<typeof mountEditor>, text: string, id = "t_1"): ThreadAnchor {
  const from = at(editor, text);
  editor.commands.setTextSelection({ from, to: from + text.length });
  const anchor = anchorFromSelection(editor.state)!;
  return { id, blockId: anchor.blockId, start: anchor.start, end: anchor.end };
}

const highlighted = (editor: ReturnType<typeof mountEditor>) => [...editor.view.dom.querySelectorAll(".comment-anchor")].map((e) => e.textContent);

describe("positive", () => {
  it("places a thread an import anchored from offsets on the text the offsets name, and anchorFromSelection reads back the same offsets", () => {
    // What the import does (decision 0119): the body stored, then anchors encoded in it from the export's offsets.
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: PAGE })));
    const [brown, lazy] = anchorsAt(ydoc, [{ blockId: "b_one", start: 10, end: 15 }, { blockId: "b_two", start: 15, end: 19 }]);
    const editor = mount(ydoc);
    const placed = placeThreads(editor.state, [
      { id: "t_brown", blockId: "b_one", start: brown!.start, end: brown!.end },
      { id: "t_lazy", blockId: "b_two", start: lazy!.start, end: lazy!.end },
    ]);
    const textOf = (p: { from: number; to: number } | null | undefined) => editor.state.doc.textBetween(p!.from, p!.to);
    expect([textOf(placed.get("t_brown")), textOf(placed.get("t_lazy"))]).toEqual(["brown", "lazy"]);
    // And the other way: a thread made in the editor is read back to the offsets the export writes.
    const made = threadOn(editor, "quick", "t_quick");
    expect(rangesOf(ydoc, [{ start: made.start!, end: made.end! }])).toEqual([{ blockId: "b_one", start: 4, end: 9 }]);
  });

  it("anchors a thread to the selected text and its block, quoting it, and highlights it", () => {
    const { first } = pair();
    const from = at(first, "brown");
    first.commands.setTextSelection({ from, to: from + 5 });
    const anchor = anchorFromSelection(first.state)!;
    expect(anchor).toMatchObject({ blockId: "b_one", quote: "brown" });
    expect(typeof anchor.start).toBe("string");
    setThreads(first, [{ id: "t_1", blockId: anchor.blockId, start: anchor.start, end: anchor.end }]);
    expect(highlighted(first)).toEqual(["brown"]);
    expect(commentsState(first.state).placed.get("t_1")).toEqual({ from, to: from + 5, block: false });
  });

  it("keeps the highlight on the same words when another device edits before them", () => {
    const { first, second, sync } = pair();
    const thread = threadOn(first, "lazy");
    setThreads(first, [thread]);
    setThreads(second, [thread]);
    second.commands.setTextSelection(at(second, "jumps"));
    typeText(second, "and then ");
    sync();
    expect(first.state.doc.textContent).toContain("and then jumps");
    expect(highlighted(first)).toEqual(["lazy"]);
    expect(highlighted(second)).toEqual(["lazy"]);
  });

  it("maps the highlight through local typing before it and inside it", () => {
    const { first } = pair();
    setThreads(first, [threadOn(first, "quick brown")]);
    first.commands.setTextSelection(at(first, "The"));
    typeText(first, "Oh, ");
    first.commands.setTextSelection(at(first, "brown"));
    typeText(first, "very ");
    expect(highlighted(first)).toEqual(["quick very brown"]);
  });

  it("anchors a whole block when nothing is selected, and marks the block", () => {
    const { first } = pair();
    first.commands.setTextSelection(at(first, "over"));
    const anchor = anchorFromSelection(first.state)!;
    expect(anchor).toEqual({ blockId: "b_two", start: null, end: null, quote: "jumps over the lazy dog" });
    setThreads(first, [{ id: "t_b", ...anchor }]);
    const block = first.view.dom.querySelector(".comment-block");
    expect(block?.textContent).toBe("jumps over the lazy dog");
    expect(block?.getAttribute("data-thread")).toBe("t_b");
  });

  it("tells the page which thread was clicked, and marks the selected one", () => {
    const onSelect = vi.fn();
    const editor = mount(jsonToYDoc({ type: "doc", content: PAGE }), onSelect);
    const thread = threadOn(editor, "fox");
    setThreads(editor, [thread]);
    const pos = at(editor, "fox") + 1;
    editor.view.someProp("handleClick", (f) => f(editor.view, pos, new MouseEvent("click")));
    expect(onSelect).toHaveBeenCalledWith("t_1");
    setActiveThread(editor, "t_1");
    expect(editor.view.dom.querySelector(".comment-active")?.textContent).toBe("fox");
    setActiveThread(editor, null);
    expect(editor.view.dom.querySelector(".comment-active")).toBeNull();
  });

  it("finds a block by id, with its position", () => {
    const state = EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content: PAGE }) });
    expect(findBlock(state.doc, "b_two")?.pos).toBe(state.doc.child(0).nodeSize);
    expect(findBlock(state.doc, "b_one")?.node.textContent).toBe("The quick brown fox");
  });

  it("finds a thread's words again once they are written back, as restoring a version does", () => {
    const ydoc = jsonToYDoc({ type: "doc", content: PAGE });
    const editor = mount(ydoc);
    const thread = { ...threadOn(editor, "brown"), quote: "brown" };
    setThreads(editor, [thread]);
    replaceBody(ydoc, { type: "doc", content: [PAGE[1]] });
    expect(highlighted(editor)).toEqual([]);
    replaceBody(ydoc, { type: "doc", content: PAGE });
    expect(highlighted(editor)).toEqual(["brown"]);
    const from = at(editor, "brown");
    expect(commentsState(editor.state).placed.get("t_1")).toEqual({ from, to: from + 5, block: false });
  });
});

describe("negative", () => {
  it("places a thread whose text was deleted nowhere, and draws nothing for it", () => {
    const { first, second, sync } = pair();
    const thread = threadOn(first, "brown ");
    setThreads(first, [thread]);
    const from = at(second, "brown ");
    second.commands.deleteRange({ from, to: from + 6 });
    sync();
    expect(first.state.doc.textContent).toContain("quick fox");
    expect(commentsState(first.state).placed.get("t_1")).toBeNull();
    expect(highlighted(first)).toEqual([]);
  });

  it("places a whole-block thread whose block is gone nowhere", () => {
    const { first } = pair();
    const placed = placeThreads(first.state, [{ id: "t_x", blockId: "b_gone", start: null, end: null }]);
    expect(placed.get("t_x")).toBeNull();
  });

  it("places a range thread whose block was deleted nowhere", () => {
    const { first } = pair();
    const thread = threadOn(first, "lazy");
    const block = findBlock(first.state.doc, "b_two")!;
    first.commands.deleteRange({ from: block.pos, to: block.pos + block.node.nodeSize });
    expect(placeThreads(first.state, [thread]).get("t_1")).toBeNull();
  });

  it("places a thread with an anchor that can't be read nowhere", () => {
    const { first } = pair();
    expect(placeThreads(first.state, [{ id: "t_x", blockId: "b_one", start: "not base64!", end: "AAAA" }]).get("t_x")).toBeNull();
  });

  it("makes no anchor where no block has an id, or for a range before the page is bound to its body", () => {
    const noId = EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "plain" }] }] }) });
    expect(anchorFromSelection(noId)).toBeNull();
    const unbound = EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content: PAGE }) });
    expect(anchorFromSelection(unbound)).toMatchObject({ blockId: "b_one", start: null });
    const selected = unbound.apply(unbound.tr.setSelection(TextSelection.create(unbound.doc, 2, 6)));
    expect(anchorFromSelection(selected)).toBeNull();
  });

  it("doesn't report a click away from any thread", () => {
    const onSelect = vi.fn();
    const editor = mount(jsonToYDoc({ type: "doc", content: PAGE }), onSelect);
    setThreads(editor, [threadOn(editor, "fox")]);
    expect(threadAt(editor.state, at(editor, "jumps") + 1)).toBeNull();
    editor.view.someProp("handleClick", (f) => f(editor.view, at(editor, "jumps") + 1, new MouseEvent("click")));
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("edge cases", () => {
  it("doesn't guess where a thread's words went when they are there twice, in another block, or were none", () => {
    const placed = (content: object[], quote?: string) => {
      const state = mount(jsonToYDoc({ type: "doc", content })).state;
      // Positions from some other document: they lead nowhere here.
      const gone = threadOn(mount(jsonToYDoc({ type: "doc", content: PAGE })), "quick");
      return placeThreads(state, [{ ...gone, ...(quote === undefined ? {} : { quote }) }]).get("t_1");
    };
    expect(placed([para("b_one", "so quick")], "quick")).toEqual({ from: 4, to: 9, block: false });
    expect(placed([para("b_one", "quick, quick")], "quick")).toBeNull();
    expect(placed([para("b_one", "slow"), para("b_two", "quick")], "quick")).toBeNull();
    expect(placed([para("b_one", "so quick")])).toBeNull();
    expect(placed([para("b_one", "a b")], " ")).toBeNull();
    expect(placed([{ type: "toggle", attrs: { id: "b_one" }, content: [para("b_in", "quick")] }], "quick")).toBeNull();
    // A mention before the words is one position, like one character.
    expect(placed([{ type: "paragraph", attrs: { id: "b_one" }, content: [{ type: "mention", attrs: { kind: "user", targetId: "u" } }, { type: "text", text: " quick" }] }], "quick")).toEqual({ from: 3, to: 8, block: false });
  });

  it("draws nothing with no threads, and leaves its state alone through edits", () => {
    const { first } = pair();
    const before = commentsState(first.state);
    typeText(first, "x");
    expect(commentsState(first.state)).toBe(before);
    expect(highlighted(first)).toEqual([]);
  });

  it("follows a range's text when its block's id changes, as a repair renames duplicates", () => {
    const { first } = pair();
    const thread = threadOn(first, "lazy");
    const block = findBlock(first.state.doc, "b_two")!;
    first.view.dispatch(first.state.tr.setNodeAttribute(block.pos, "id", "b_renamed"));
    expect(findBlock(first.state.doc, "b_two")).toBeNull();
    setThreads(first, [thread]);
    expect(highlighted(first)).toEqual(["lazy"]);
  });

  it("keeps a block thread when all of the block's text is deleted", () => {
    const { first } = pair();
    first.commands.setTextSelection(at(first, "over"));
    const { quote: _quote, ...anchor } = anchorFromSelection(first.state)!;
    setThreads(first, [{ id: "t_b", ...anchor }]);
    const block = findBlock(first.state.doc, "b_two")!;
    first.commands.deleteRange({ from: block.pos + 1, to: block.pos + block.node.nodeSize - 1 });
    expect(commentsState(first.state).placed.get("t_b")).toMatchObject({ block: true });
  });

  it("collapses a range that local deletion empties", () => {
    const { first } = pair();
    setThreads(first, [threadOn(first, "lazy")]);
    const from = at(first, "the lazy");
    first.commands.deleteRange({ from, to: from + "the lazy".length });
    expect(commentsState(first.state).placed.get("t_1")).toBeNull();
  });

  it("cuts a long quote at MAX_QUOTE characters, and quotes across blocks with a space", () => {
    const long = "word ".repeat(200);
    const editor = mount(jsonToYDoc({ type: "doc", content: [para("b_long", long), para("b_next", "next")] }));
    editor.commands.setTextSelection({ from: 1, to: long.length + 1 });
    expect(anchorFromSelection(editor.state)!.quote).toHaveLength(MAX_QUOTE);
    editor.commands.setTextSelection({ from: long.length - 3, to: long.length + 6 });
    expect(anchorFromSelection(editor.state)!.quote).toBe("ord  nex");
  });

  it("picks the innermost of overlapping threads, and either thread is drawn", () => {
    const editor = mount(jsonToYDoc({ type: "doc", content: PAGE }));
    setThreads(editor, [threadOn(editor, "quick brown fox", "t_outer"), threadOn(editor, "brown", "t_inner")]);
    expect(threadAt(editor.state, at(editor, "brown") + 2)).toBe("t_inner");
    expect(threadAt(editor.state, at(editor, "quick") + 1)).toBe("t_outer");
  });

  it("replaces the threads it draws when given new ones, and draws a thread again when its text comes back", () => {
    const editor = mount(jsonToYDoc({ type: "doc", content: PAGE }));
    const thread = threadOn(editor, "fox");
    setThreads(editor, [thread]);
    setThreads(editor, []);
    expect(highlighted(editor)).toEqual([]);
    setThreads(editor, [thread]);
    expect(highlighted(editor)).toEqual(["fox"]);
  });
});
