import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { generateDocument } from "./fixtures.ts";
import { DocumentError, parseDoc } from "./validate.ts";
import { BODY, decodeDoc, docToYDoc, emptyDoc, encodeDoc, jsonToYDoc, measureYjs, yDocToDoc } from "./yjs.ts";
import { replaceBody } from "./replace.ts";

const para = (text: string, id: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
const simple = { type: "doc", content: [para("hello", "a"), para("world", "b")] };
/** The 5,000-block round trip takes about 1 s locally and up to 7 s on CI's shared runners, past Vitest's 5 s default. */
const LARGE_TIMEOUT_MS = 60_000;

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
    it("replaces a body with another in one transaction, sent to another copy as one update", () => {
      const live = jsonToYDoc(simple);
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(live));
      const updates: Uint8Array[] = [];
      live.on("update", (u: Uint8Array, origin: unknown) => origin === "import" && updates.push(u));
      const next = { type: "doc", content: [para("hello", "a"), para("there", "b"), para("new", "c")] };
      replaceBody(live, next, "import");
      expect(updates).toHaveLength(1);
      Y.applyUpdate(copy, updates[0]!);
      expect(yDocToDoc(copy).eq(parseDoc(next))).toBe(true);
      expect(yDocToDoc(live).eq(parseDoc(next))).toBe(true);
    });

    it("leaves the blocks that don't change as they were, so an edit made meanwhile to one of them survives", () => {
      const live = jsonToYDoc(simple);
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(live));
      // Someone else adds to the first paragraph while the replacement, which keeps that paragraph, is on its way.
      const first = other.getXmlFragment(BODY).get(0) as Y.XmlElement;
      (first.get(0) as Y.XmlText).insert(5, "!");
      replaceBody(live, { type: "doc", content: [para("hello", "a"), para("changed", "b")] });
      Y.applyUpdate(live, Y.encodeStateAsUpdate(other));
      expect(yDocToDoc(live).toJSON().content.map((p: { content: { text: string }[] }) => p.content[0]!.text)).toEqual(["hello!", "changed"]);
    });
    it("round-trips a small document exactly", () => {
      const back = yDocToDoc(jsonToYDoc(simple));
      expect(back.eq(parseDoc(simple))).toBe(true);
    });

    it("round-trips the 5,000-block benchmark page with every block type, mark and attribute", () => {
      const json = generateDocument({ blocks: 5000, seed: 3 });
      const original = parseDoc(json);
      expect(yDocToDoc(jsonToYDoc(json)).eq(original)).toBe(true);
    }, LARGE_TIMEOUT_MS);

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
    it("refuses a replacement that isn't a valid document, leaving the body as it was", () => {
      const live = jsonToYDoc(simple);
      const before = Y.encodeStateVector(live);
      expect(() => replaceBody(live, { type: "doc", content: [{ type: "nope" }] })).toThrow(DocumentError);
      expect(Y.encodeStateVector(live)).toEqual(before);
    });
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

  describe("edge cases", () => {
    it("replaces an empty body, and changes nothing when the content is the same", () => {
      const empty = new Y.Doc();
      replaceBody(empty, simple);
      expect(yDocToDoc(empty).eq(parseDoc(simple))).toBe(true);
      const before = Y.encodeStateVector(empty);
      replaceBody(empty, simple);
      expect(Y.encodeStateVector(empty)).toEqual(before);
    });
    const roundTrip = (json: unknown) => yDocToDoc(decodeDoc(encodeDoc(jsonToYDoc(json))));
    /** A snapshot plus two deltas, where the second delta depends on the first. */
    function snapshotAndDeltas() {
      const ydoc = jsonToYDoc(simple);
      const snapshot = encodeDoc(ydoc);
      const sv0 = Y.encodeStateVector(ydoc);
      appendParagraph(ydoc, "c1", "c");
      const sv1 = Y.encodeStateVector(ydoc);
      const d1 = Y.encodeStateAsUpdate(ydoc, sv0);
      appendParagraph(ydoc, "d1", "d");
      const d2 = Y.encodeStateAsUpdate(ydoc, sv1);
      return { snapshot, d1, d2 };
    }

    it("is idempotent when the same update is applied twice", () => {
      const bytes = encodeDoc(jsonToYDoc(simple));
      const twice = yDocToDoc(decodeDoc(bytes, bytes));
      expect(twice.eq(parseDoc(simple))).toBe(true);
      expect(twice.childCount).toBe(2);
    });

    it("converges when incremental updates arrive out of order", () => {
      const { snapshot, d1, d2 } = snapshotAndDeltas();
      const inOrder = yDocToDoc(decodeDoc(snapshot, d1, d2));
      const outOfOrder = yDocToDoc(decodeDoc(snapshot, d2, d1));
      expect(outOfOrder.textContent).toBe("helloworldc1d1");
      expect(outOfOrder.eq(inOrder)).toBe(true);
    });

    it("rejects a delta without its base instead of reading it as an empty page", () => {
      const { d2 } = snapshotAndDeltas();
      expect(() => decodeDoc(d2)).toThrow(DocumentError);
      expect(() => decodeDoc(d2)).toThrow(/incomplete Yjs history: an update depends on earlier updates that are missing/);
    });

    it("rejects a snapshot plus a delta whose middle delta is missing", () => {
      const { snapshot, d2 } = snapshotAndDeltas();
      expect(() => decodeDoc(snapshot, d2)).toThrow(/incomplete Yjs history/);
    });

    it("rejects a delete-only update whose deleted content was never received", () => {
      const ydoc = jsonToYDoc(simple);
      const base = encodeDoc(ydoc);
      const sv = Y.encodeStateVector(ydoc);
      const body = ydoc.getXmlFragment(BODY);
      body.delete(0, 1);
      const deleteOnly = Y.encodeStateAsUpdate(ydoc, sv);
      expect(() => decodeDoc(deleteOnly)).toThrow(/incomplete Yjs history/);
      // With its base it applies cleanly and removes the first paragraph.
      expect(yDocToDoc(decodeDoc(base, deleteOnly)).textContent).toBe("world");
    });

    it("round-trips an empty Y.Doc: two bytes [0, 0] that read back as a new page", () => {
      const bytes = encodeDoc(new Y.Doc());
      expect(Array.from(bytes)).toEqual([0, 0]);
      expect(yDocToDoc(decodeDoc(bytes)).eq(emptyDoc())).toBe(true);
    });

    it("round-trips the new-page document exactly", () => {
      expect(yDocToDoc(decodeDoc(encodeDoc(docToYDoc(emptyDoc())))).toJSON()).toEqual({
        type: "doc",
        content: [{ type: "paragraph", attrs: { id: null } }],
      });
    });

    it("reads an empty paragraph element as the new-page document", () => {
      const ydoc = new Y.Doc();
      ydoc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("paragraph")]);
      expect(yDocToDoc(ydoc).eq(emptyDoc())).toBe(true);
    });

    it("returns a fresh but equal empty document each time", () => {
      expect(emptyDoc()).not.toBe(emptyDoc());
      expect(emptyDoc().eq(emptyDoc())).toBe(true);
    });

    it("round-trips a single 1 MB text node", () => {
      const text = "x".repeat(1024 * 1024);
      const json = { type: "doc", content: [para(text, "big")] };
      const bytes = encodeDoc(jsonToYDoc(json));
      expect(bytes.length).toBeGreaterThan(1024 * 1024);
      const back = yDocToDoc(decodeDoc(bytes));
      expect(back.textContent).toHaveLength(1024 * 1024);
      expect(back.eq(parseDoc(json))).toBe(true);
    });

    it("round-trips emoji, ZWJ sequences, astral letters, RTL, combining marks and zero-width characters", () => {
      const text = "héllo 👨‍👩‍👧‍👦 שלום 𝔘𝔫𝔦 e\u0301 \u200b مرحبا";
      expect(roundTrip({ type: "doc", content: [para(text, "u")] }).textContent).toBe(text);
    });

    it("round-trips whitespace-only text exactly", () => {
      expect(roundTrip({ type: "doc", content: [para("  \t ", "w")] }).textContent).toBe("  \t ");
    });

    it("refuses to store a lone surrogate (it would come back from Yjs as U+FFFD)", () => {
      const json = { type: "doc", content: [para("a\ud83db", "s")] };
      expect(() => jsonToYDoc(json)).toThrow(/text must be well-formed UTF-16/);
      expect(() => measureYjs(json, () => 0)).toThrow(/text must be well-formed UTF-16/);
    });

    // y-prosemirror stores inline atoms (mention, hardBreak) as XmlElements without marks. parseDoc therefore
    // refuses marks on them, so they can never be silently lost on save.
    it("refuses marks on mentions and hard breaks rather than losing them in Yjs", () => {
      const withMarked = (inline: Record<string, unknown>) => ({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "a" }, inline] }],
      });
      const boldMention = withMarked({ type: "mention", attrs: { kind: "user", targetId: "u" }, marks: [{ type: "bold" }] });
      const linkedBreak = withMarked({ type: "hardBreak", marks: [{ type: "link", attrs: { href: "https://a.com" } }] });
      expect(() => jsonToYDoc(boldMention)).toThrow(/marks aren't allowed on mention/);
      expect(() => jsonToYDoc(linkedBreak)).toThrow(/marks aren't allowed on hardBreak/);
      expect(() => measureYjs(boldMention, () => 0)).toThrow(/marks aren't allowed/);
      // Unmarked atoms next to marked text round-trip exactly.
      const ok = {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "a", marks: [{ type: "bold" }] },
              { type: "mention", attrs: { kind: "user", targetId: "u" } },
              { type: "hardBreak" },
            ],
          },
        ],
      };
      expect(roundTrip(ok).eq(parseDoc(ok))).toBe(true);
    });

    // KNOWN LIMITATION: decodeDoc does not check for trailing bytes; a valid update followed by junk is accepted.
    // Acceptable: this is Yjs's own decoder behavior, and the content is still validated by yDocToDoc.
    it("accepts a valid update followed by a trailing zero byte", () => {
      const bytes = encodeDoc(jsonToYDoc(simple));
      expect(yDocToDoc(decodeDoc(new Uint8Array([...bytes, 0]))).eq(parseDoc(simple))).toBe(true);
    });

    it("rejects a truncated update and a single zero byte", () => {
      const bytes = encodeDoc(jsonToYDoc(simple));
      expect(() => decodeDoc(bytes.slice(0, bytes.length - 3))).toThrow(/invalid Yjs update: Unexpected end of array/);
      expect(() => decodeDoc(new Uint8Array([0]))).toThrow(/invalid Yjs update/);
    });

    it("rejects the whole list when a later update is bad, even after a good one", () => {
      const bytes = encodeDoc(jsonToYDoc(simple));
      expect(() => decodeDoc(bytes, new Uint8Array(0))).toThrow(/update must be non-empty bytes/);
      expect(() => decodeDoc(bytes, [1, 2] as unknown as Uint8Array)).toThrow(/update must be non-empty bytes/);
      expect(() => decodeDoc(bytes, new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/invalid Yjs update/);
    });

    it("accepts a Node Buffer (a Uint8Array subclass)", () => {
      expect(yDocToDoc(decodeDoc(Buffer.from(encodeDoc(jsonToYDoc(simple))))).childCount).toBe(2);
    });

    it("ignores other shared types and other fragments in the Y.Doc", () => {
      const ydoc = jsonToYDoc(simple);
      ydoc.getMap("meta").set("k", 1);
      ydoc.getXmlFragment("other").insert(0, [new Y.XmlElement("whiteboard")]);
      expect(yDocToDoc(decodeDoc(encodeDoc(ydoc))).eq(parseDoc(simple))).toBe(true);
      const onlyOther = new Y.Doc();
      onlyOther.getXmlFragment("other").insert(0, [new Y.XmlElement("paragraph")]);
      expect(yDocToDoc(onlyOther).eq(emptyDoc())).toBe(true);
    });

    it("rejects remote text placed directly in the body (no block around it)", () => {
      const ydoc = new Y.Doc();
      ydoc.getXmlFragment(BODY).insert(0, [new Y.XmlText("loose")]);
      expect(() => yDocToDoc(ydoc)).toThrow(/invalid Yjs body: Unknown node type: undefined/);
    });

    it("type-checks remote attributes: a string heading level is rejected, a number accepted", () => {
      const heading = (level: unknown) => {
        const ydoc = new Y.Doc();
        const h = new Y.XmlElement("heading");
        h.setAttribute("level", level as string);
        ydoc.getXmlFragment(BODY).insert(0, [h]);
        return ydoc;
      };
      expect(() => yDocToDoc(heading("2"))).toThrow(/doc\/0 \(heading\): level must be one of 1, 2, 3/);
      expect(yDocToDoc(heading(2)).firstChild?.attrs["level"]).toBe(2);
    });

    it("rejects remote text with an unsafe link mark or an unknown mark", () => {
      const withMark = (attrs: Record<string, unknown>) => {
        const ydoc = new Y.Doc();
        const p = new Y.XmlElement("paragraph");
        const text = new Y.XmlText();
        text.insert(0, "click", attrs);
        p.insert(0, [text]);
        ydoc.getXmlFragment(BODY).insert(0, [p]);
        return ydoc;
      };
      expect(() => yDocToDoc(withMark({ link: { href: "javascript:alert(1)" } }))).toThrow(/doc\/0\/0 \(text\): link href must be/);
      expect(() => yDocToDoc(withMark({ highlight: {} }))).toThrow(/invalid Yjs body: There is no mark type highlight/);
    });

    it("reads the same Y.Doc repeatedly with equal, separate results", () => {
      const ydoc = jsonToYDoc(simple);
      const first = yDocToDoc(ydoc);
      const second = yDocToDoc(ydoc);
      expect(first).not.toBe(second);
      expect(first.eq(second)).toBe(true);
    });

    it("keeps an encoded snapshot unchanged by later edits to the source Y.Doc", () => {
      const ydoc = jsonToYDoc(simple);
      const bytes = encodeDoc(ydoc);
      appendParagraph(ydoc, "after", "z");
      expect(yDocToDoc(decodeDoc(bytes)).childCount).toBe(2);
      expect(yDocToDoc(ydoc).childCount).toBe(3);
    });

    it("leaves the Y.Doc readable after a rejected remote edit is removed", () => {
      const ydoc = jsonToYDoc(simple);
      appendParagraph(ydoc, "copy", "a");
      expect(() => yDocToDoc(ydoc)).toThrow(/duplicate block id "a"/);
      const body = ydoc.getXmlFragment(BODY);
      body.delete(body.length - 1, 1);
      expect(yDocToDoc(ydoc).eq(parseDoc(simple))).toBe(true);
    });

    it("measures a one-block document and reads the clock exactly 8 times", () => {
      let calls = 0;
      const metrics = measureYjs({ type: "doc", content: [{ type: "paragraph" }] }, () => ++calls);
      expect(calls).toBe(8);
      // Yjs picks a random 32-bit client id and writes it as a varint of 1 to 5 bytes, so the size varies.
      expect(metrics).toEqual({ blocks: 1, encodedBytes: expect.any(Number), loadMs: 1, encodeMs: 1, decodeMs: 1, readBackMs: 1 });
      expect(metrics.encodedBytes).toBeGreaterThanOrEqual(23);
      expect(metrics.encodedBytes).toBeLessThanOrEqual(27);
    });

    it("reports negative durations as-is when the injected clock goes backwards", () => {
      let t = 100;
      const metrics = measureYjs(simple, () => (t -= 5));
      expect([metrics.loadMs, metrics.encodeMs, metrics.decodeMs, metrics.readBackMs]).toEqual([-5, -5, -5, -5]);
    });
  });
});
