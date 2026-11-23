import { describe, expect, it } from "vitest";
import { schema } from "./schema.ts";
import { checkDepth, checkNodeLocal, checkTableWidths, DocumentError, MAX_DEPTH, parseDoc } from "./validate.ts";

const node = (type: string, attrs: Record<string, unknown> = {}, marks: { type: string; attrs?: object }[] = []) =>
  schema.nodes[type]!.create(attrs, null, marks.map((m) => schema.marks[m.type]!.create(m.attrs)));
const text = (t: string, marks: { type: string; attrs?: object }[] = []) => schema.text(t, marks.map((m) => schema.marks[m.type]!.create(m.attrs)));
const nested = (depth: number): object => (depth === 0 ? { type: "paragraph" } : { type: "quote", content: [nested(depth - 1)] });

describe("checkNodeLocal, checkTableWidths and checkDepth", () => {
  describe("positive", () => {
    it("accepts valid nodes of every attribute-bearing type", () => {
      for (const n of [
        node("paragraph", { id: "p1" }),
        node("paragraph"),
        node("heading", { id: "h", level: 2 }),
        node("orderedList", { start: 3 }),
        node("todo", { checked: true }),
        node("image", { attachmentId: "a", width: 10 }),
        node("file", { attachmentId: "a", name: "n.pdf", size: 1 }),
        node("callout", { icon: "!" }),
        node("code", { language: "ts" }),
        node("tableCell", { header: true }),
        node("pageLink", { pageId: "p" }),
        node("linkCard", { url: "https://example.com", title: null }),
        node("mention", { kind: "user", targetId: "u" }),
        text("hi", [{ type: "link", attrs: { href: "https://example.com" } }, { type: "bold" }]),
      ]) {
        expect(() => checkNodeLocal(n)).not.toThrow();
      }
    });

    it("accepts tables whose rows have equal widths, and depth exactly at the limit", () => {
      expect(() => checkTableWidths([3, 3, 3])).not.toThrow();
      expect(() => checkDepth(nested(MAX_DEPTH))).not.toThrow();
      expect(() => checkDepth(nested(MAX_DEPTH - 5), 5)).not.toThrow();
    });
  });

  describe("negative", () => {
    it.each([
      ["blank id", node("paragraph", { id: "  " }), /id must be a non-blank/],
      ["heading level", node("heading", { level: 9 }), /level must be one of/],
      ["list start", node("orderedList", { start: 0 }), /start must be an integer/],
      ["todo checked", node("todo", { checked: "yes" }), /checked must be a boolean/],
      ["image attachment", node("image", { attachmentId: "" }), /attachmentId is required/],
      ["image width", node("image", { attachmentId: "a", width: -1 }), /width must be null/],
      ["file name", node("file", { attachmentId: "a", name: " " }), /name is required/],
      ["file size", node("file", { attachmentId: "a", name: "n", size: 1.5 }), /size must be null/],
      ["callout icon", node("callout", { icon: 3 }), /icon must be null or a string/],
      ["code language", node("code", { language: 3 }), /language must be null or a string/],
      ["cell header", node("tableCell", { header: "x" }), /header must be a boolean/],
      ["lone surrogate", text("a\uD800"), /well-formed/],
      ["page link", node("pageLink", { pageId: "" }), /pageId is required/],
      ["link card url", node("linkCard", { url: "javascript:alert(1)" }), /url must be an http/],
      ["link card title", node("linkCard", { url: "https://e.com", title: 1 }), /title must be null/],
      ["mention kind", node("mention", { kind: "team", targetId: "t" }), /kind must be one of/],
      ["mention target", node("mention", { kind: "user", targetId: "" }), /targetId is required/],
      ["unsafe link mark", text("x", [{ type: "link", attrs: { href: "data:x" } }]), /link href/],
      ["marks on a mention", node("mention", { kind: "user", targetId: "u" }, [{ type: "bold" }]), /marks aren't allowed/],
    ])("rejects %s", (_name, n, message) => {
      expect(() => checkNodeLocal(n)).toThrow(message);
    });

    it("rejects ragged tables and over-deep nesting", () => {
      expect(() => checkTableWidths([2, 3])).toThrow(/row 1 has 3 cells, expected 2/);
      expect(() => checkDepth(nested(MAX_DEPTH + 1))).toThrow(DocumentError);
      expect(() => checkDepth(nested(MAX_DEPTH - 4), 5)).toThrow(/deeper than/);
    });
  });

  describe("edge cases", () => {
    it("checks one node only: a bad child is the caller's concern", () => {
      const quote = schema.nodes["quote"]!.create(null, [node("heading", { level: 9 })]);
      expect(() => checkNodeLocal(quote)).not.toThrow();
      expect(() => parseDoc({ type: "doc", content: [quote.toJSON()] })).toThrow(/level must be one of/);
    });

    it("names the location in its errors, defaulting to the node type", () => {
      expect(() => checkNodeLocal(node("todo", { checked: 1 }))).toThrow(/^todo: /);
      expect(() => checkNodeLocal(node("todo", { checked: 1 }), "doc/3 (todo)")).toThrow(/^doc\/3 \(todo\): /);
    });

    it("treats an empty table and a single row as valid widths, and a null id as no id", () => {
      expect(() => checkTableWidths([])).not.toThrow();
      expect(() => checkTableWidths([1])).not.toThrow();
      expect(() => checkNodeLocal(node("paragraph", { id: null }))).not.toThrow();
    });

    it("leaves duplicate ids to parseDoc", () => {
      expect(() => checkNodeLocal(node("paragraph", { id: "same" }))).not.toThrow();
      const doc = { type: "doc", content: [{ type: "paragraph", attrs: { id: "same" } }, { type: "paragraph", attrs: { id: "same" } }] };
      expect(() => parseDoc(doc)).toThrow(/duplicate block id "same"/);
    });
  });
});
