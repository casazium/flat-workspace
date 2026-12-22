// @vitest-environment happy-dom
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleOf } from "./drag.ts";
import { canFormat, hasMark, isEmptyPage, linkOf, removeLink, setLink, toggleFormat } from "./format.ts";
import { parseDoc } from "../validate.ts";
import { yDocToDoc } from "../yjs.ts";
import { mountBlocks, p, unmountAll } from "./setup.ts";
import { typeText } from "./testing.ts";

/** Formatting, links, opening links and the empty page's hint (decision 0125). */
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});
type Mounted = ReturnType<typeof mountBlocks>["editor"];
const select = (editor: Mounted, from: number, to: number) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
const apply = (editor: Mounted, tr: ReturnType<typeof toggleFormat>) => tr !== null && editor.view.dispatch(tr);
const linked = (t: string, href: string) => ({ type: "text", text: t, marks: [{ type: "link", attrs: { href } }] });
const hint = (editor: Mounted) => editor.view.dom.querySelector(".empty-hint")?.getAttribute("data-hint") ?? null;
/** A click on the element, as the browser sends it. */
const click = (el: Element, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event.defaultPrevented;
};

describe("positive", () => {
  it("toggles a mark on the selection, and knows when all of it has the mark", () => {
    const { editor } = mountBlocks([p("Ship it now", "b_1")]);
    select(editor, 1, 8);
    expect(hasMark(editor.state, "bold")).toBe(false);
    apply(editor, toggleFormat(editor.state, "bold"));
    expect(hasMark(editor.state, "bold")).toBe(true);
    select(editor, 1, 12);
    // Partly bold counts as not bold, and pressing makes all of it bold.
    expect(hasMark(editor.state, "bold")).toBe(false);
    apply(editor, toggleFormat(editor.state, "bold"));
    expect(hasMark(editor.state, "bold")).toBe(true);
    apply(editor, toggleFormat(editor.state, "bold"));
    expect(editor.state.doc.rangeHasMark(1, 12, editor.schema.marks["bold"]!)).toBe(false);
  });

  it("links a selection, reads its address, and removes the whole link", () => {
    const { editor } = mountBlocks([p("Read the brief", "b_1")]);
    select(editor, 6, 15);
    apply(editor, setLink(editor.state, " example.com "));
    expect(linkOf(editor.state)).toBe("https://example.com");
    select(editor, 10, 12);
    editor.view.dispatch(removeLink(editor.state));
    expect(editor.state.doc.rangeHasMark(1, 15, editor.schema.marks["link"]!)).toBe(false);
  });

  it("says how to start on an empty page, and stops once something's written", () => {
    const { editor } = mountBlocks([p("", "b_1")]);
    expect(hint(editor)).toBe("Write here, or type / for headings, lists, tables and more.");
    typeText(editor, "H");
    expect(hint(editor)).toBeNull();
  });

  it("opens a link in a new tab on a Ctrl-click, or any click on a page that can't be edited", () => {
    const opened: unknown[][] = [];
    vi.spyOn(window, "open").mockImplementation((...a) => (opened.push(a), null));
    const { editor } = mountBlocks([{ type: "paragraph", attrs: { id: "b_1" }, content: [linked("brief", "https://e.com/b")] }]);
    const a = editor.view.dom.querySelector("a")!;
    expect(click(a, { ctrlKey: true })).toBe(true);
    expect(click(a, { metaKey: true })).toBe(true);
    const viewer = mountBlocks([{ type: "paragraph", attrs: { id: "b_1" }, content: [linked("brief", "mailto:a@e.com")] }], { editable: false }).editor;
    expect(click(viewer.view.dom.querySelector("a")!)).toBe(true);
    expect(opened).toEqual([
      ["https://e.com/b", "_blank", "noopener,noreferrer"],
      ["https://e.com/b", "_blank", "noopener,noreferrer"],
      // An email address goes to the mail app, leaving no empty tab.
      ["mailto:a@e.com", "_self"],
    ]);
  });
});

describe("negative", () => {
  it("refuses addresses that may not be stored, and marks where marks can't go", () => {
    const { editor } = mountBlocks([p("Words", "b_1"), { type: "code", attrs: { id: "b_c", language: null }, content: [{ type: "text", text: "let x" }] }]);
    select(editor, 1, 6);
    for (const wrong of ["javascript:alert(1)", "data:text/html,x", "", "two words", "https://user:pw@e.com", "ftp://e.com"]) expect(setLink(editor.state, wrong)).toBeNull();
    const code = editor.state.doc.child(0).nodeSize + 1;
    select(editor, code, code + 3);
    expect(toggleFormat(editor.state, "bold")).toBeNull();
    expect(setLink(editor.state, "example.com")).toBeNull();
    expect(linkOf(editor.state)).toBeNull();
  });

  it("follows no link in the app's own tab, and opens none on a plain click while editing", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { editor } = mountBlocks([{ type: "paragraph", attrs: { id: "b_1" }, content: [linked("brief", "https://e.com/b")] }]);
    expect(click(editor.view.dom.querySelector("a")!)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    // A click elsewhere is the editor's own.
    expect(click(editor.view.dom.querySelector("p")!)).toBe(false);
  });

  it("shows no hint, and no drag handle, where it doesn't help", () => {
    expect(hint(mountBlocks([p("", "b_1")], { editable: false }).editor)).toBeNull();
    expect(hint(mountBlocks([p("", "b_1"), p("", "b_2")]).editor)).toBeNull();
    expect(hint(mountBlocks([{ type: "heading", attrs: { id: "b_h", level: 1 }, content: [] }]).editor)).toBeNull();
    const { editor } = mountBlocks([p("", "b_1")]);
    handleOf(editor.view)!.show(0);
    expect((editor.view.dom.parentElement!.querySelector(".drag-handle") as HTMLElement).hidden).toBe(true);
  });
});

describe("edge cases", () => {
  it("marks and links the text around a mention or a line break, never the mention or the break, so the stored copy agrees", () => {
    const { editor, ydoc } = mountBlocks([
      { type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { kind: "user", targetId: "u_1" } }, { type: "text", text: " now" }, { type: "hardBreak" }, { type: "text", text: "next" }] },
    ]);
    select(editor, 1, editor.state.doc.firstChild!.nodeSize - 1);
    apply(editor, toggleFormat(editor.state, "bold"));
    apply(editor, setLink(editor.state, "e.com"));
    const marks: Array<[string, string[]]> = [];
    editor.state.doc.firstChild!.forEach((n) => marks.push([n.type.name, n.marks.map((m) => m.type.name)]));
    expect(marks).toEqual([["text", ["bold", "link"]], ["mention", []], ["text", ["bold", "link"]], ["hardBreak", []], ["text", ["bold", "link"]]]);
    expect(hasMark(editor.state, "bold")).toBe(true);
    // What the editor holds is what's stored, and it's a valid document.
    expect(() => parseDoc(editor.getJSON())).not.toThrow();
    expect(yDocToDoc(ydoc).toJSON()).toEqual(editor.state.doc.toJSON());
    apply(editor, toggleFormat(editor.state, "bold"));
    expect(editor.state.doc.rangeHasMark(0, editor.state.doc.content.size, editor.schema.marks["bold"]!)).toBe(false);
  });

  it("takes bold off a selection that also covers a code block, and offers nothing for a picture alone", () => {
    const { editor } = mountBlocks([{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "bold", marks: [{ type: "bold" }] }] }, { type: "code", attrs: { id: "b_c", language: null }, content: [{ type: "text", text: "x" }] }]);
    select(editor, 1, editor.state.doc.content.size - 1);
    expect(hasMark(editor.state, "bold")).toBe(true);
    expect(canFormat(editor.state, "bold")).toBe(true);
    apply(editor, toggleFormat(editor.state, "bold"));
    expect(editor.state.doc.rangeHasMark(0, editor.state.doc.content.size, editor.schema.marks["bold"]!)).toBe(false);
    const code = editor.state.doc.child(0).nodeSize + 1;
    select(editor, code, code + 1);
    expect([canFormat(editor.state, "bold"), canFormat(editor.state, "link"), hasMark(editor.state, "bold"), hasMark(editor.state, "nope")]).toEqual([false, false, false, false]);
  });

  it("has nothing to mark or link in an empty selection", () => {
    const { editor } = mountBlocks([p("Words", "b_1")]);
    select(editor, 2, 2);
    expect(hasMark(editor.state, "bold")).toBe(false);
    expect(toggleFormat(editor.state, "bold")).toBeNull();
    expect(linkOf(editor.state)).toBeNull();
  });

  it("relinks a selection across two links as one, and removes both links it touches in full", () => {
    const { editor } = mountBlocks([{ type: "paragraph", attrs: { id: "b_1" }, content: [linked("one", "https://a.com"), { type: "text", text: " and " }, linked("two", "https://b.com")] }]);
    select(editor, 2, 12);
    expect(linkOf(editor.state)).toBe("https://a.com");
    editor.view.dispatch(removeLink(editor.state));
    expect(editor.state.doc.rangeHasMark(1, 12, editor.schema.marks["link"]!)).toBe(false);
    select(editor, 1, 12);
    apply(editor, setLink(editor.state, "https://c.com"));
    const hrefs = new Set<string>();
    editor.state.doc.descendants((n) => void n.marks.forEach((m) => hrefs.add(String(m.attrs["href"]))));
    expect([...hrefs]).toEqual(["https://c.com"]);
    select(editor, 3, 5);
    apply(editor, setLink(editor.state, "https://d.com"));
    const marks: number[] = [];
    editor.state.doc.descendants((n) => void (n.isText && marks.push(n.marks.length)));
    expect(Math.max(...marks)).toBe(1);
    expect(linkOf(editor.state)).toBe("https://d.com");
  });

  it("brings the hint back when the page is emptied, and with the page made editable again", () => {
    const { editor } = mountBlocks([p("x", "b_1")]);
    expect(isEmptyPage(editor.state.doc)).toBe(false);
    select(editor, 1, 2);
    editor.view.dispatch(editor.state.tr.deleteSelection());
    expect(hint(editor)).not.toBeNull();
    editor.setEditable(false);
    expect(hint(editor)).toBeNull();
    editor.setEditable(true);
    expect(hint(editor)).not.toBeNull();
  });
});
