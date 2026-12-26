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
      [{ type: "file", attrs: { attachmentId: "a2", name: "f.pdf" } }, ["div", { "data-type": "file", "data-attachment": "a2", "data-name": "f.pdf" }, "f.pdf"]],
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
      expect(getAttrs("tableCell", "th")).toEqual({ header: true, align: null });
      expect(getAttrs("tableCell", "td", { "data-align": "right" })).toEqual({ header: false, align: "right" });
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

  describe("edge cases", () => {
    it("allows an empty heading (inline*) at levels 1 and 3", () => {
      for (const level of [1, 3]) {
        const h = node({ type: "heading", attrs: { level } });
        expect(() => h.check()).not.toThrow();
        expect(h.content.size).toBe(0);
        expect(toDOM({ type: "heading", attrs: { level } })).toEqual([`h${level}`, {}, 0]);
      }
    });

    it("only parses h1 to h3 from HTML", () => {
      expect(rules("heading").map((r) => r.tag)).toEqual(["h1", "h2", "h3"]);
    });

    // KNOWN LIMITATION: the schema itself does not limit heading levels; a level-4 heading built directly
    // (not through parseDoc) renders as <h4>. Acceptable: parseDoc is the gate for every stored or remote document.
    it("renders an out-of-range heading level verbatim when built without parseDoc", () => {
      expect(toDOM({ type: "heading", attrs: { level: 4 } })).toEqual(["h4", {}, 0]);
    });

    it("keeps a code block of only whitespace and newlines exactly, and preserves whitespace when parsing", () => {
      const code = node({ type: "code", content: [{ type: "text", text: "\n\n  \t\n" }] });
      expect(() => code.check()).not.toThrow();
      expect(code.textContent).toBe("\n\n  \t\n");
      expect(rules("code")[0]?.preserveWhitespace).toBe("full");
    });

    it("allows an empty code block but rejects a hard break inside one (text* only)", () => {
      expect(node({ type: "code" }).childCount).toBe(0);
      expect(() => node({ type: "code", content: [{ type: "hardBreak" }] }).check()).toThrow(/Invalid content for node code/);
    });

    it("omits an empty-string language and icon when rendering", () => {
      expect(toDOM({ type: "code", attrs: { language: "" } })).toEqual(["pre", {}, ["code", 0]]);
      expect(toDOM({ type: "callout", attrs: { icon: "" }, content: [p()] })).toEqual(["aside", {}, 0]);
    });

    it("accepts a table with exactly one cell, and rejects an empty row or cell", () => {
      const one = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p()] }] }] };
      expect(() => node(one).check()).not.toThrow();
      expect(node(one).firstChild?.firstChild?.attrs["header"]).toBe(false);
      expect(() => node({ type: "tableRow", content: [] }).check()).toThrow(/tableRow/);
      expect(() => node({ type: "tableCell", content: [] }).check()).toThrow(/tableCell/);
    });

    it("parses <td> with no attrs as a plain cell with no alignment", () => {
      expect(getAttrs("tableCell", "td")).toEqual({ header: false, align: null });
    });

    it("renders an aligned cell with its alignment, and an unaligned one without attributes", () => {
      expect(toDOM({ type: "tableCell", attrs: { align: "center" }, content: [p()] })).toEqual(["td", { "data-align": "center", style: "text-align: center" }, 0]);
      expect(toDOM({ type: "tableCell", attrs: { header: true, align: "left" }, content: [p()] })).toEqual(["th", { "data-align": "left", style: "text-align: left" }, 0]);
      expect(toDOM({ type: "tableCell", attrs: { align: null }, content: [p()] })).toEqual(["td", 0]);
    });

    it("renders an ordered list starting at 1 the same as one with start omitted", () => {
      const li = [{ type: "listItem", content: [p()] }];
      expect(toDOM({ type: "orderedList", attrs: { start: 1 }, content: li })).toEqual(["ol", {}, 0]);
      expect(toDOM({ type: "orderedList", content: li })).toEqual(toDOM({ type: "orderedList", attrs: { start: 1 }, content: li }));
      expect(toDOM({ type: "orderedList", attrs: { start: 2 }, content: li })).toEqual(["ol", { start: "2" }, 0]);
    });

    it("renders start 0 or the string \"1\" as an explicit start attribute (strict === 1 check)", () => {
      const li = [{ type: "listItem", content: [p()] }];
      expect(toDOM({ type: "orderedList", attrs: { start: 0 }, content: li })).toEqual(["ol", { start: "0" }, 0]);
      expect(toDOM({ type: "orderedList", attrs: { start: "1" }, content: li })).toEqual(["ol", { start: "1" }, 0]);
    });

    it.each([
      ["1", 1],
      ["007", 7],
      ["999999", 999_999],
      ["1000000", 1_000_000],
    ])("parses the plain decimal ol start %j as %s", (start, expected) => {
      expect(getAttrs("orderedList", "ol", { start })).toEqual({ id: null, start: expected });
    });

    it.each([[" 3 "], [""], ["+2"], ["2.0"], ["Infinity"], ["0x10"], ["1e3"], ["-0"], ["٣"]])(
      "falls back to 1 for the non-decimal ol start %j",
      (start) => {
        expect(getAttrs("orderedList", "ol", { start })).toEqual({ id: null, start: 1 });
      },
    );

    it.each([
      ["1000001", 1_000_000],
      ["99999999999999999999", 1_000_000],
      ["0", 1],
      ["000", 1],
    ])("clamps the ol start %j to %s", (start, expected) => {
      expect(getAttrs("orderedList", "ol", { start })).toEqual({ id: null, start: expected });
    });

    it("treats data-checked case-sensitively: only exactly \"true\" checks a todo", () => {
      expect(getAttrs("todo", "div[data-type=todo]", { "data-checked": "TRUE" })).toEqual({ id: null, checked: false });
    });

    it("omits falsy ids (empty string, 0) but keeps a whitespace-only id when rendering", () => {
      expect(toDOM({ type: "paragraph", attrs: { id: "" } })).toEqual(["p", {}, 0]);
      expect(toDOM({ type: "paragraph", attrs: { id: 0 } })).toEqual(["p", {}, 0]);
      expect(toDOM({ type: "paragraph", attrs: { id: " " } })).toEqual(["p", { "data-id": " " }, 0]);
    });

    it("renders Unicode and emoji file names and mention targets verbatim", () => {
      expect(toDOM({ type: "file", attrs: { attachmentId: "a", name: "📄 résumé.pdf" } })).toEqual([
        "div",
        { "data-type": "file", "data-attachment": "a", "data-name": "📄 résumé.pdf" },
        "📄 résumé.pdf",
      ]);
      expect(toDOM({ type: "mention", attrs: { kind: "page", targetId: "שלום" } })).toEqual([
        "span",
        { "data-type": "mention", "data-kind": "page", "data-target": "שלום" },
      ]);
    });

    it("drops a link whose <a> has no href value, and keeps an uppercase-scheme href unchanged", () => {
      const link = (schema.marks.link?.spec.parseDOM ?? [])[0] as TagParseRule;
      expect(link.getAttrs?.(el({}) as never)).toBe(false);
      expect(link.getAttrs?.(el({ href: "HTTPS://E.COM" }) as never)).toEqual({ href: "HTTPS://E.COM" });
    });

    it("makes links non-inclusive so typing at the end of a link does not extend it", () => {
      expect(schema.marks.link?.spec.inclusive).toBe(false);
    });

    it("merges adjacent text nodes with the same marks into one", () => {
      expect(node({ type: "code", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }).childCount).toBe(1);
    });

    it("lets a list item hold a divider after its first paragraph, but rejects an empty quote", () => {
      expect(() => node({ type: "listItem", content: [p(), { type: "divider" }] }).check()).not.toThrow();
      expect(() => node({ type: "quote", content: [] }).check()).toThrow(/quote/);
    });
  });
});
