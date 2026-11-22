import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { generateDocument } from "./fixtures.ts";
import { DocumentError, parseDoc } from "./validate.ts";
import { BODY, decodeDoc, docToYDoc, emptyDoc, encodeDoc, jsonToYDoc, measureYjs, yDocToDoc } from "./yjs.ts";

const para = (text: string, id: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
const simple = { type: "doc", content: [para("hello", "a"), para("world", "b")] };

/** Append a paragraph straight into the Yjs body, as a remote client's binding would. */
function appendParagraph(ydoc: Y.Doc, text: string, id: string): void {
  const p = new Y.XmlElement("paragraph");
  p.setAttribute("id", id);
  p.insert(0, [new Y.XmlText(text)]);
  const body = ydoc.getXmlFragment(BODY);
  body.insert(body.length, [p]);
}

describe("Yjs body", () => {
  describe("positive", () => {
    it("round-trips a small document exactly", () => {
      const back = yDocToDoc(jsonToYDoc(simple));
      expect(back.eq(parseDoc(simple))).toBe(true);
    });

    it("round-trips the 5,000-block benchmark page with every block type, mark and attribute", () => {
      const json = generateDocument({ blocks: 5000, seed: 3 });
      const original = parseDoc(json);
      expect(yDocToDoc(jsonToYDoc(json)).eq(original)).toBe(true);
    });

    it("round-trips through encoded bytes, as stored on the server", () => {
      const json = generateDocument({ blocks: 300, seed: 5 });
      const bytes = encodeDoc(jsonToYDoc(json));
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(yDocToDoc(decodeDoc(bytes)).eq(parseDoc(json))).toBe(true);
    });

    it("rebuilds from a snapshot plus later incremental updates", () => {
      const ydoc = jsonToYDoc(simple);
      const snapshot = encodeDoc(ydoc);
      const before = Y.encodeStateVector(ydoc);
      appendParagraph(ydoc, "later", "c");
      const delta = Y.encodeStateAsUpdate(ydoc, before);
      const rebuilt = yDocToDoc(decodeDoc(snapshot, delta));
      expect(rebuilt.childCount).toBe(3);
      expect(rebuilt.lastChild?.textContent).toBe("later");
    });

    it("merges concurrent edits from two clients to the same result", () => {
      const a = jsonToYDoc(simple);
      const b = decodeDoc(encodeDoc(a));
      appendParagraph(a, "from A", "x");
      appendParagraph(b, "from B", "y");
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      const docA = yDocToDoc(a);
      expect(docA.eq(yDocToDoc(b))).toBe(true);
      expect(docA.childCount).toBe(4);
      expect(docA.textContent).toContain("from A");
      expect(docA.textContent).toContain("from B");
    });

    it("reads an empty body as a new page with one empty paragraph", () => {
      const doc = yDocToDoc(new Y.Doc());
      expect(doc.eq(emptyDoc())).toBe(true);
      expect(doc.firstChild?.type.name).toBe("paragraph");
    });

    it("loads an already-validated node directly", () => {
      expect(yDocToDoc(docToYDoc(parseDoc(simple))).childCount).toBe(2);
    });

    it("measures the Yjs path and confirms the round trip", () => {
      let tick = 0;
      const metrics = measureYjs(simple, () => (tick += 10));
      expect(metrics).toEqual({ blocks: 2, encodedBytes: expect.any(Number), loadMs: 10, encodeMs: 10, decodeMs: 10, readBackMs: 10 });
      expect(metrics.encodedBytes).toBeGreaterThan(0);
    });

    it("measures with the real clock by default", () => {
      const metrics = measureYjs(generateDocument({ blocks: 50 }));
      expect(metrics.blocks).toBe(50);
      expect(metrics.loadMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe("negative", () => {
    it("refuses to load an invalid document into Yjs", () => {
      expect(() => jsonToYDoc({ type: "doc", content: [] })).toThrow(DocumentError);
      expect(() => jsonToYDoc({ type: "doc", content: [{ type: "linkCard", attrs: { url: "javascript:x" } }] })).toThrow(
        /url must be/,
      );
    });

    it("rejects a remote update that adds an unsafe link card", () => {
      const ydoc = jsonToYDoc(simple);
      const card = new Y.XmlElement("linkCard");
      card.setAttribute("url", "javascript:alert(1)");
      ydoc.getXmlFragment(BODY).insert(0, [card]);
      expect(() => yDocToDoc(ydoc)).toThrow(/url must be/);
    });

    it("rejects a remote update that duplicates a block id", () => {
      const ydoc = jsonToYDoc(simple);
      appendParagraph(ydoc, "copy", "a");
      expect(() => yDocToDoc(ydoc)).toThrow(/duplicate block id "a"/);
    });

    it("rejects a remote update with an unknown node type", () => {
      const ydoc = new Y.Doc();
      ydoc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("whiteboard")]);
      expect(() => yDocToDoc(ydoc)).toThrow(DocumentError);
    });

    it("rejects a remote update with invalid nesting", () => {
      const ydoc = new Y.Doc();
      const list = new Y.XmlElement("bulletList");
      list.insert(0, [new Y.XmlElement("paragraph")]);
      ydoc.getXmlFragment(BODY).insert(0, [list]);
      expect(() => yDocToDoc(ydoc)).toThrow(DocumentError);
    });

    it("rejects bytes that aren't a Yjs update", () => {
      expect(() => decodeDoc(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(DocumentError);
      expect(() => decodeDoc(new Uint8Array(0))).toThrow(/non-empty bytes/);
      expect(() => decodeDoc("not bytes" as unknown as Uint8Array)).toThrow(/non-empty bytes/);
      expect(() => decodeDoc()).toThrow(/at least one update/);
    });

    it("refuses to measure an invalid document", () => {
      expect(() => measureYjs({ type: "doc", content: [] })).toThrow(DocumentError);
    });
  });
});
