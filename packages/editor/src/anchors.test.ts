import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { anchorsAt, rangesOf, type EncodedAnchor } from "./anchors.ts";
import { schema } from "./schema.ts";
import { BODY, jsonToYDoc } from "./yjs.ts";

const text = (t: string) => ({ type: "text", text: t });
const para = (id: string, ...content: unknown[]) => ({ type: "paragraph", attrs: { id }, content });
const mention = { type: "mention", attrs: { kind: "page", targetId: "p1" } };
const DOC = {
  type: "doc",
  content: [
    para("a", text("hello world")),
    para("b", text("one "), mention, text(" two")),
    { type: "quote", attrs: { id: "q" }, content: [para("inner", text("nested words"))] },
    para("empty"),
  ],
};

/** The body as it is stored and read back: an update keeps its items' ids, so anchors made on one hold for the other. */
const stored = (json: unknown) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(jsonToYDoc(json)));
  return doc;
};
describe("positive", () => {
  it("encodes ranges that decode to the same block and offsets, in the body stored from the same Y.Doc", () => {
    const made = jsonToYDoc(DOC);
    const ranges = [
      { blockId: "a", start: 0, end: 5 },
      { blockId: "a", start: 6, end: 11 },
      { blockId: "b", start: 2, end: 7 },
      { blockId: "inner", start: 7, end: 12 },
    ];
    const anchors = anchorsAt(made, ranges);
    expect(anchors.every((a) => a !== null)).toBe(true);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(made));
    expect(rangesOf(copy, anchors as EncodedAnchor[])).toEqual(ranges);
  });

  it("follows the text when the body is edited before the range", () => {
    const ydoc = stored(DOC);
    const [anchor] = anchorsAt(ydoc, [{ blockId: "a", start: 6, end: 11 }]);
    const block = ydoc.getXmlFragment(BODY).get(0) as Y.XmlElement;
    (block.get(0) as Y.XmlText).insert(0, ">> ");
    expect(rangesOf(ydoc, [anchor!])).toEqual([{ blockId: "a", start: 9, end: 14 }]);
  });
});

describe("negative", () => {
  it("makes no anchor for a block that isn't there, isn't text, or a range that is empty, reversed or too long", () => {
    const ydoc = stored(DOC);
    expect(
      anchorsAt(ydoc, [
        { blockId: "missing", start: 0, end: 1 },
        { blockId: "q", start: 0, end: 1 },
        { blockId: "a", start: 3, end: 3 },
        { blockId: "a", start: 4, end: 2 },
        { blockId: "a", start: 0, end: 12 },
        { blockId: "a", start: -1, end: 2 },
        { blockId: "a", start: 0.5, end: 2 },
        { blockId: "empty", start: 0, end: 1 },
      ]),
    ).toEqual([null, null, null, null, null, null, null, null]);
  });

  it("finds nothing for anchors that don't decode, belong to another body, or whose text was deleted", () => {
    const ydoc = stored(DOC);
    const [own] = anchorsAt(ydoc, [{ blockId: "a", start: 0, end: 5 }]);
    const [elsewhere] = anchorsAt(stored(DOC), [{ blockId: "a", start: 0, end: 5 }]);
    (((ydoc.getXmlFragment(BODY).get(0) as Y.XmlElement).get(0)) as Y.XmlText).delete(0, 11);
    expect(rangesOf(ydoc, [{ start: "not base64!", end: "x" }, elsewhere!, own!])).toEqual([null, null, null]);
  });

  it("finds nothing for a range whose ends are now in different blocks", () => {
    const ydoc = stored(DOC);
    const [a] = anchorsAt(ydoc, [{ blockId: "a", start: 0, end: 5 }]);
    const [b] = anchorsAt(ydoc, [{ blockId: "b", start: 0, end: 3 }]);
    expect(rangesOf(ydoc, [{ start: a!.start, end: b!.end }])).toEqual([null]);
  });
});

describe("edge cases", () => {
  it("answers nothing for no ranges or anchors, without reading the body", () => {
    const ydoc = new Y.Doc();
    expect(anchorsAt(ydoc, [])).toEqual([]);
    expect(rangesOf(ydoc, [])).toEqual([]);
  });

  it("covers a whole block, one character, and text after an inline node; Unicode counts as the editor counts it", () => {
    const ydoc = stored({ type: "doc", content: [para("u", text("héllo 😀 wörld")), para("b", text("one "), mention, text(" two"))] });
    const size = "héllo 😀 wörld".length;
    const ranges = [
      { blockId: "u", start: 0, end: size },
      { blockId: "u", start: 6, end: 8 },
      { blockId: "b", start: 4, end: 5 },
      { blockId: "b", start: 5, end: 9 },
    ];
    expect(rangesOf(ydoc, anchorsAt(ydoc, ranges) as EncodedAnchor[])).toEqual(ranges);
  });

  it("uses the first block when an id repeats, and leaves out a block whose id was removed", () => {
    // A valid body never repeats an id; a client's update could, and the first one wins, as the editor's search does.
    const ydoc = stored({ type: "doc", content: [para("x", text("first")), para("y", text("second"))] });
    (ydoc.getXmlFragment(BODY).get(1) as Y.XmlElement).setAttribute("id", "x");
    const [anchor] = anchorsAt(ydoc, [{ blockId: "x", start: 0, end: 5 }]);
    expect(rangesOf(ydoc, [anchor!])).toEqual([{ blockId: "x", start: 0, end: 5 }]);
    // It is in the first block's text: with that block's id gone, the second "x" doesn't take it.
    (ydoc.getXmlFragment(BODY).get(0) as Y.XmlElement).removeAttribute("id");
    expect(rangesOf(ydoc, [anchor!])).toEqual([null]);
  });
});
