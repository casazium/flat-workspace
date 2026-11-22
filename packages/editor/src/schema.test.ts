import { blockTypes } from "@workspace/schema";
import type { Node as PMNode, TagParseRule } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import { schema } from "./schema.ts";

const node = (json: Record<string, unknown>): PMNode => schema.nodeFromJSON(json);
const toDOM = (json: Record<string, unknown>) => {
  const n = node(json);
  return n.type.spec.toDOM?.(n);
};
const p = (text = "x") => ({ type: "paragraph", content: [{ type: "text", text }] });
const el = (attrs: Record<string, string>) => ({ getAttribute: (name: string) => attrs[name] ?? null });
const rules = (type: string) => (schema.nodes[type]?.spec.parseDOM ?? []) as TagParseRule[];
const getAttrs = (type: string, tag: string, attrs: Record<string, string> = {}) => {
  const rule = rules(type).find((r) => r.tag === tag);
  if (!rule) throw new Error(`no ${tag} rule on ${type}`);
  return rule.getAttrs ? rule.getAttrs(el(attrs) as never) : rule.attrs;
};

describe("schema", () => {
  describe("positive", () => {
    it("has a node for every block type in @workspace/schema, and each is in the block group", () => {
      for (const type of blockTypes) {
        expect(schema.nodes[type], type).toBeDefined();
        expect(schema.nodes[type]?.isInGroup("block"), type).toBe(true);
      }
    });

    it("gives every block node an id attribute defaulting to null", () => {
      for (const type of [...blockTypes, "listItem"]) {
        expect(schema.nodes[type]?.spec.attrs?.["id"], type).toEqual({ default: null });
      }
    });

    it("renders block ids as data-id and omits them when unassigned", () => {
      expect(toDOM({ type: "paragraph", attrs: { id: "b1" } })).toEqual(["p", { "data-id": "b1" }, 0]);
      expect(toDOM({ type: "paragraph" })).toEqual(["p", {}, 0]);
    });

    it.each([
      [{ type: "heading", attrs: { level: 2 } }, ["h2", {}, 0]],
      [{ type: "bulletList", content: [{ type: "listItem", content: [p()] }] }, ["ul", {}, 0]],
      [{ type: "orderedList", content: [{ type: "listItem", content: [p()] }] }, ["ol", {}, 0]],
      [{ type: "orderedList", attrs: { start: 4 }, content: [{ type: "listItem", content: [p()] }] }, ["ol", { start: "4" }, 0]],
      [{ type: "listItem", content: [p()] }, ["li", {}, 0]],
      [{ type: "todo", content: [p()] }, ["div", { "data-type": "todo", "data-checked": "false" }, 0]],
      [{ type: "todo", attrs: { checked: true }, content: [p()] }, ["div", { "data-type": "todo", "data-checked": "true" }, 0]],
      [{ type: "toggle", content: [p()] }, ["details", {}, 0]],
      [{ type: "quote", content: [p()] }, ["blockquote", {}, 0]],
      [{ type: "code" }, ["pre", {}, ["code", 0]]],
      [{ type: "code", attrs: { language: "ts" } }, ["pre", { "data-language": "ts" }, ["code", 0]]],
      [{ type: "callout", content: [p()] }, ["aside", {}, 0]],
      [{ type: "callout", attrs: { icon: "info" }, content: [p()] }, ["aside", { "data-icon": "info" }, 0]],
      [{ type: "divider" }, ["hr", {}]],
      [{ type: "image", attrs: { attachmentId: "a1" } }, ["figure", { "data-type": "image", "data-attachment": "a1" }]],
      [{ type: "file", attrs: { attachmentId: "a2", name: "f.pdf" } }, ["div", { "data-type": "file", "data-attachment": "a2" }, "f.pdf"]],
      [{ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p()] }] }] }, ["table", {}, ["tbody", 0]]],
      [{ type: "tableRow", content: [{ type: "tableCell", content: [p()] }] }, ["tr", 0]],
      [{ type: "tableCell", content: [p()] }, ["td", 0]],
      [{ type: "tableCell", attrs: { header: true }, content: [p()] }, ["th", 0]],
      [{ type: "pageLink", attrs: { pageId: "pg" } }, ["div", { "data-type": "page-link", "data-page": "pg" }]],
      [{ type: "linkCard", attrs: { url: "https://e.com" } }, ["div", { "data-type": "link-card", "data-url": "https://e.com" }]],
      [{ type: "mention", attrs: { kind: "user", targetId: "u1" } }, ["span", { "data-type": "mention", "data-kind": "user", "data-target": "u1" }]],
      [{ type: "hardBreak" }, ["br"]],
    ])("renders %j", (json, expected) => {
      expect(toDOM(json)).toEqual(expected);
    });

    it("renders marks, with safe rel on links", () => {
      const marks = schema.marks;
      expect(marks.bold?.spec.toDOM?.(marks.bold.create(), true)).toEqual(["strong", 0]);
      expect(marks.italic?.spec.toDOM?.(marks.italic.create(), true)).toEqual(["em", 0]);
      expect(marks.underline?.spec.toDOM?.(marks.underline.create(), true)).toEqual(["u", 0]);
      expect(marks.strike?.spec.toDOM?.(marks.strike.create(), true)).toEqual(["s", 0]);
      expect(marks.inlineCode?.spec.toDOM?.(marks.inlineCode.create(), true)).toEqual(["code", 0]);
      expect(marks.link?.spec.toDOM?.(marks.link.create({ href: "https://e.com" }), true)).toEqual([
        "a",
        { href: "https://e.com", rel: "noopener noreferrer nofollow" },
        0,
      ]);
    });

    it("parses ids and attributes back from HTML", () => {
      expect(getAttrs("paragraph", "p", { "data-id": "b7" })).toEqual({ id: "b7" });
      expect(getAttrs("heading", "h3", { "data-id": "h" })).toEqual({ id: "h", level: 3 });
      expect(getAttrs("bulletList", "ul")).toEqual({ id: null });
      expect(getAttrs("orderedList", "ol", { start: "5" })).toEqual({ id: null, start: 5 });
      expect(getAttrs("listItem", "li")).toEqual({ id: null });
      expect(getAttrs("todo", "div[data-type=todo]", { "data-checked": "true" })).toEqual({ id: null, checked: true });
      expect(getAttrs("toggle", "details")).toEqual({ id: null });
      expect(getAttrs("quote", "blockquote")).toEqual({ id: null });
      expect(getAttrs("code", "pre", { "data-language": "py" })).toEqual({ id: null, language: "py" });
      expect(getAttrs("callout", "aside", { "data-icon": "warn" })).toEqual({ id: null, icon: "warn" });
      expect(getAttrs("divider", "hr")).toEqual({ id: null });
      expect(getAttrs("table", "table")).toEqual({ id: null });
      expect(getAttrs("tableCell", "th")).toEqual({ header: true });
      const link = (schema.marks.link?.spec.parseDOM ?? [])[0] as TagParseRule;
      expect(link.getAttrs?.(el({ href: "https://e.com" }) as never)).toEqual({ href: "https://e.com" });
    });

    it("keeps code blocks free of marks", () => {
      expect(schema.nodes["code"]?.allowsMarkType(schema.marks.bold!)).toBe(false);
    });
  });

  describe("negative", () => {
    it("defaults todo to unchecked and ordered lists to 1 when HTML attributes are missing or bad", () => {
      expect(getAttrs("todo", "div[data-type=todo]")).toEqual({ id: null, checked: false });
      expect(getAttrs("todo", "div[data-type=todo]", { "data-checked": "yes" })).toEqual({ id: null, checked: false });
      expect(getAttrs("orderedList", "ol")).toEqual({ id: null, start: 1 });
      expect(getAttrs("orderedList", "ol", { start: "0" })).toEqual({ id: null, start: 1 });
      expect(getAttrs("orderedList", "ol", { start: "-3" })).toEqual({ id: null, start: 1 });
      expect(getAttrs("orderedList", "ol", { start: "2.5" })).toEqual({ id: null, start: 1 });
      expect(getAttrs("orderedList", "ol", { start: "abc" })).toEqual({ id: null, start: 1 });
    });

    it("has no node types beyond the MVP set", () => {
      const allowed = new Set([...blockTypes, "doc", "listItem", "tableRow", "tableCell", "text", "mention", "hardBreak"]);
      expect(Object.keys(schema.nodes).filter((n) => !allowed.has(n as never))).toEqual([]);
    });

    it("rejects unknown node types", () => {
      expect(() => node({ type: "whiteboard" })).toThrow(RangeError);
    });

    it.each([["javascript:alert(1)"], ["JAVASCRIPT:alert(1)"], ["data:text/html,<b>x</b>"], ["vbscript:x"], ["/relative"], [" https://e.com"]])(
      "drops the link (keeps the text) when pasted HTML has href %j",
      (href) => {
        const link = (schema.marks.link?.spec.parseDOM ?? [])[0] as TagParseRule;
        expect(link.getAttrs?.(el({ href }) as never)).toBe(false);
      },
    );

    it("requires attributes that have no default when an attrs object is given", () => {
      expect(() => node({ type: "file", attrs: { attachmentId: "a" } })).toThrow(/name/);
      expect(() => node({ type: "mention", attrs: { kind: "user" } })).toThrow(/targetId/);
      expect(() => node({ type: "linkCard", attrs: { title: "t" } })).toThrow(/url/);
    });

    it("does NOT enforce required attributes when attrs is omitted entirely, so parseDoc must", () => {
      // ProseMirror fills nulls in this case; validate.test.ts covers the rejection.
      expect(node({ type: "image" }).attrs["attachmentId"]).toBeNull();
      expect(node({ type: "pageLink" }).attrs["pageId"]).toBeNull();
    });

    it("rejects invalid nesting", () => {
      expect(() => node({ type: "doc", content: [] }).check()).toThrow();
      expect(() => node({ type: "bulletList", content: [p()] }).check()).toThrow();
      expect(() => node({ type: "listItem", content: [{ type: "divider" }] }).check()).toThrow();
      expect(() => node({ type: "tableCell", content: [{ type: "heading" }] }).check()).toThrow();
      expect(() => node({ type: "doc", content: [{ type: "text", text: "loose" }] }).check()).toThrow();
    });

    it("rejects marks inside code blocks", () => {
      expect(() =>
        node({ type: "code", content: [{ type: "text", text: "x", marks: [{ type: "bold" }] }] }).check(),
      ).toThrow();
    });
  });
});
