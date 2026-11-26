import { BODY } from "@workspace/editor";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { copyDoc, fullCheck } from "./gate.ts";
import { CorruptPage, elementJSON, isValid, repair } from "./repair.ts";
import { elements, page, paragraph } from "./testkit.ts";
import { yXmlFragmentToProsemirrorJSON } from "y-prosemirror";

const body = (d: Y.Doc) => d.getXmlFragment(BODY);
const fixed = (d: Y.Doc) => {
  const r = repair(d);
  Y.applyUpdate(d, r.update);
  return r.note;
};

describe("repair", () => {
  describe("positive", () => {
    it("removes an invalid block and keeps every valid one", () => {
      const d = page(10);
      const before = body(d).length;
      body(d).insert(3, [new Y.XmlElement("bogus")]);
      expect(isValid(d)).toBe(false);
      const note = fixed(d);
      expect(note.removedBlocks).toEqual([{ index: 3, reason: expect.stringContaining("bogus") }]);
      expect(body(d).length).toBe(before);
      expect(() => fullCheck(d)).not.toThrow();
    });

    it("gives duplicate ids fresh ids, keeping the first and recording the mapping", () => {
      const d = new Y.Doc();
      body(d).insert(0, [paragraph("same", "first"), paragraph("same", "second"), paragraph("same~2", "taken")]);
      const note = fixed(d);
      expect(note.renamedIds).toEqual({ same: ["same~3"] });
      expect(elements(body(d), "paragraph").map((p) => p.getAttribute("id"))).toEqual(["same", "same~3", "same~2"]);
      expect(() => fullCheck(d)).not.toThrow();
    });

    it("serializes blocks exactly as y-prosemirror does", () => {
      const d = page(40);
      Y.transact(d, () => (elements(body(d), "paragraph")[0]!.get(0) as Y.XmlText).format(0, 2, { bold: {} }));
      expect({ type: "doc", content: body(d).toArray().map((b) => elementJSON(b as Y.XmlElement)) }).toEqual(yXmlFragmentToProsemirrorJSON(body(d)));
    });
  });

  describe("negative", () => {
    it("refuses a page with a foreign root type, which it can't fix", () => {
      const d = page(3);
      d.getMap("evil").set("k", 1);
      expect(isValid(d)).toBe(false);
      expect(() => repair(d)).toThrow(CorruptPage);
    });

    it.each([
      ["bare text", (d: Y.Doc) => body(d).insert(0, [new Y.XmlText("loose")])],
      ["an unknown attribute", (d: Y.Doc) => (body(d).get(0) as Y.XmlElement).setAttribute("onclick", "x")],
      ["a nested bad block", (d: Y.Doc) => {
        const q = new Y.XmlElement("quote");
        q.insert(0, [new Y.XmlElement("bogus")]);
        body(d).insert(0, [q]);
      }],
    ])("removes a block with %s", (_n, damage) => {
      const d = page(5);
      damage(d);
      expect(fixed(d).removedBlocks).toHaveLength(1);
      expect(isValid(d)).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("drops attributes on the body, and leaves the original document untouched until applied", () => {
      const d = page(3);
      Y.XmlElement.prototype.setAttribute.call(body(d), "k", "v");
      const before = Y.encodeStateAsUpdate(d);
      const { update, note } = repair(d);
      expect(note.bodyAttributes).toEqual(["k"]);
      expect(Y.encodeStateAsUpdate(d)).toEqual(before);
      Y.applyUpdate(d, update);
      expect(isValid(d)).toBe(true);
    });

    it("can remove every block, leaving a valid empty page", () => {
      const d = new Y.Doc();
      body(d).insert(0, [new Y.XmlElement("bogus"), new Y.XmlElement("script")]);
      expect(fixed(d).removedBlocks).toHaveLength(2);
      expect(body(d).length).toBe(0);
      expect(isValid(d)).toBe(true);
    });

    it("reports a page too deep to repair as corrupt, not as a stack overflow", () => {
      const d = new Y.Doc();
      d.transact(() => {
        let current = new Y.XmlElement("quote");
        body(d).insert(0, [current]);
        for (let i = 0; i < 30_000; i++) {
          const next = new Y.XmlElement("quote");
          current.insert(0, [next]);
          current = next;
        }
      });
      expect(isValid(d)).toBe(false);
      expect(() => repair(d)).toThrow(CorruptPage);
    });

    it("changes nothing on a page that's already valid", () => {
      const d = page(5);
      const note = repair(copyDoc(d)).note;
      expect(note).toEqual({ removedBlocks: [], renamedIds: {}, bodyAttributes: [] });
    });
  });
});
