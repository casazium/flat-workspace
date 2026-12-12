import { describe, expect, it } from "vitest";
import type { Node as PMNode } from "prosemirror-model";
import { diffVersion, parseDoc } from "./index.ts";

type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; text?: string };
const p = (id: string | null, text = ""): J => ({ type: "paragraph", attrs: { id }, ...(text === "" ? {} : { content: [{ type: "text", text }] }) });
const holder = (type: string, id: string, ...content: J[]): J => ({ type, attrs: { id }, content });
const todo = (id: string, checked: boolean, ...content: J[]): J => ({ type: "todo", attrs: { id, checked }, content });
const item = (id: string, text: string): J => holder("listItem", `i${id}`, p(id, text));
const table = (id: string, cell: string): J => holder("table", id, { type: "tableRow", content: [{ type: "tableCell", content: [p(null, cell)] }] });
const doc = (...content: J[]): PMNode => parseDoc({ type: "doc", content });

/** The page as shown: each marked or top block's type or text, with its mark. */
function shown(version: PMNode, current: PMNode) {
  const diff = diffVersion(version, current);
  const marks = diff.marks.map((m) => {
    const node = diff.doc.nodeAt(m.from)!;
    expect(m.to - m.from).toBe(node.nodeSize);
    return `${m.change} ${node.attrs["id"] ?? node.textContent}`;
  });
  return { text: Array.from({ length: diff.doc.childCount }, (_, i) => diff.doc.child(i).textContent), marks };
}

describe("positive", () => {
  it("marks blocks changed, removed and added since, each where it is, and leaves the rest", () => {
    const result = shown(doc(p("a", "same"), p("b", "before"), p("c", "gone"), p("d", "end")), doc(p("a", "same"), p("n", "new"), p("b", "after"), p("d", "end")));
    expect(result).toEqual({ text: ["same", "new", "before", "gone", "end"], marks: ["added n", "changed b", "removed c"] });
  });

  it("looks inside lists, quotes, to-dos and toggles, marking only what differs", () => {
    const was = doc(holder("bulletList", "l", item("1", "one"), item("2", "two")), holder("quote", "q", p("q1", "said"), holder("toggle", "t", p("t1", "open"), p("t2", "in"))));
    const is = doc(holder("bulletList", "l", item("1", "one"), item("3", "three"), item("2", "deux")), holder("quote", "q", p("q1", "said"), holder("toggle", "t", p("t1", "open"))));
    const result = shown(was, is);
    expect(result.marks).toEqual(["added i3", "changed 2", "removed t2"]);
    expect(result.text).toEqual(["onethreetwo", "saidopenin"]);
  });

  it("marks a to-do ticked since, and its text on its own", () => {
    expect(shown(doc(todo("x", false, p("x1", "do"))), doc(todo("x", true, p("x1", "do")))).marks).toEqual(["changed x"]);
    expect(shown(doc(todo("x", false, p("x1", "do"))), doc(todo("x", true, p("x1", "done")))).marks).toEqual(["changed x", "changed x1"]);
  });

  it("shows a block moved since once, where it was, and says if it changed too", () => {
    expect(shown(doc(p("a", "1"), p("b", "2"), p("c", "3"), p("d", "4")), doc(p("b", "2"), p("c", "3"), p("d", "4"), p("a", "1")))).toEqual({ text: ["1", "2", "3", "4"], marks: ["moved a"] });
    expect(shown(doc(p("a", "1"), p("b", "2"), p("c", "3")), doc(p("b", "2"), p("c", "3"), p("a", "one")))).toEqual({ text: ["1", "2", "3"], marks: ["changed a"] });
  });

  it("finds a block moved into or out of another", () => {
    const loose = doc(p("a", "1"), holder("quote", "q", p("b", "2")));
    const inside = doc(holder("quote", "q", p("b", "2"), p("a", "1")));
    expect(shown(loose, inside)).toEqual({ text: ["1", "2"], marks: ["moved a"] });
    expect(shown(inside, loose)).toEqual({ text: ["21"], marks: ["moved a"] });
  });
});

describe("negative", () => {
  it("marks nothing between two that read the same", () => {
    const page = () => doc(p("a", "1"), holder("bulletList", "l", item("1", "one")), table("t", "cell"), p(null, "no id"));
    expect(diffVersion(page(), page()).marks).toEqual([]);
    expect(diffVersion(page(), page()).doc.eq(page())).toBe(true);
  });

  it("doesn't take a block of another kind under the same id for the same block inside", () => {
    expect(shown(doc(p("a", "text")), doc(holder("quote", "a", p("b", "text"))))).toEqual({ text: ["text"], marks: ["changed a"] });
    expect(shown(doc(holder("bulletList", "l", item("1", "one"))), doc(holder("orderedList", "l", item("1", "one")))).marks).toEqual(["changed l"]);
    const { doc: merged, marks } = diffVersion(doc(holder("quote", "a", p("b", "text"))), doc(holder("bulletList", "a", item("1", "one"))));
    expect(marks.map((m) => m.change)).toEqual(["changed"]);
    expect(merged.textContent).toBe("text");
  });

  it("changes neither document it compares", () => {
    const [was, is] = [doc(p("a", "1"), p("b", "2")), doc(p("b", "3"))];
    const before = [JSON.stringify(was), JSON.stringify(is)];
    diffVersion(was, is);
    expect([JSON.stringify(was), JSON.stringify(is)]).toEqual(before);
  });
});

describe("edge cases", () => {
  it("matches blocks without ids by what they say, each one once", () => {
    expect(shown(doc(p(null, "x"), p(null, "x"), p(null, "y")), doc(p(null, "x"), p(null, "y"), p(null, "z")))).toEqual({ text: ["x", "x", "y", "z"], marks: ["removed x", "added z"] });
    expect(shown(doc(p(null, "x"), p(null, "x"), p(null, "y")), doc(p(null, "x"), p(null, "x"))).marks).toEqual(["removed y"]);
  });

  it("marks everything against an empty page, but not the empty paragraph an empty page reads as", () => {
    const empty = doc(p(null));
    expect(shown(doc(p("a", "1"), p("b", "2")), empty).marks).toEqual(["removed a", "removed b"]);
    expect(shown(empty, doc(p("a", "1")))).toEqual({ text: ["", "1"], marks: ["added a"] });
    expect(shown(empty, empty).marks).toEqual([]);
    // An empty paragraph someone wrote has an id, and counts.
    expect(shown(doc(p("a", "1"), p("e")), doc(p("a", "1"))).marks).toEqual(["removed e"]);
  });

  it("compares a table whole, and blocks with no text by their settings", () => {
    expect(shown(doc(table("t", "old")), doc(table("t", "new")))).toEqual({ text: ["old"], marks: ["changed t"] });
    const image = (src: string): J => ({ type: "image", attrs: { id: "im", url: src, alt: "" } });
    expect(shown(doc(image("https://a.example/1.png")), doc(image("https://a.example/2.png"))).marks).toEqual(["changed im"]);
  });

  it("marks the first paragraph of an item replaced by another, leaving the item a valid one", () => {
    const { doc: merged, marks } = diffVersion(doc(holder("bulletList", "l", holder("listItem", "i", p("a", "1")))), doc(holder("bulletList", "l", holder("listItem", "i", p("b", "2")))));
    expect(marks.map((m) => m.change)).toEqual(["removed", "added"]);
    expect(() => merged.check()).not.toThrow();
  });

  it("puts a reversed page in the version's order, with one block left in place", () => {
    const ids = Array.from({ length: 6 }, (_, i) => `b${i}`);
    const result = shown(doc(...ids.map((id) => p(id, id))), doc(...[...ids].reverse().map((id) => p(id, id))));
    expect(result.text).toEqual(ids);
    expect(result.marks).toHaveLength(5);
    expect(result.marks.every((m) => m.startsWith("moved "))).toBe(true);
  });

  it("compares long pages in good time", () => {
    const ids = Array.from({ length: 5_000 }, (_, i) => `b${i}`);
    const was = doc(...ids.map((id) => p(id, id)));
    const is = doc(...ids.filter((_, i) => i % 2 === 0).map((id) => p(id, `${id}!`)), ...ids.map((id) => p(`n${id}`, id)));
    const started = performance.now();
    expect(diffVersion(was, is).marks).toHaveLength(10_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
