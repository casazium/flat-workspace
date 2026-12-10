import { getSchema } from "@tiptap/core";
import { schema } from "../index.ts";
import { generateDocument } from "../fixtures.ts";
import { describe, expect, it } from "vitest";
import { schemaExtensions } from "./extensions.ts";

const tiptap = getSchema(schemaExtensions());
const names = (m: Record<string, unknown>) => Object.keys(m).sort();

describe("schemaExtensions", () => {
  describe("positive", () => {
    it("produces exactly our nodes and marks, and nothing from StarterKit", () => {
      expect(names(tiptap.nodes)).toEqual(names(schema.nodes));
      expect(names(tiptap.marks)).toEqual(names(schema.marks));
    });

    it("keeps doc as the top node", () => {
      expect(tiptap.topNodeType.name).toBe("doc");
    });

    it("matches our content rules, groups and node flags", () => {
      for (const [name, ours] of Object.entries(schema.nodes)) {
        const theirs = tiptap.nodes[name];
        expect(theirs, name).toBeDefined();
        expect(theirs?.spec.content ?? "", name).toBe(ours.spec.content ?? "");
        expect(theirs?.spec.group ?? "", name).toBe(ours.spec.group ?? "");
        expect(theirs?.isAtom, name).toBe(ours.isAtom);
        expect(theirs?.isInline, name).toBe(ours.isInline);
        expect(theirs?.spec.code === true, name).toBe(ours.spec.code === true);
      }
    });

    it("has the same attributes, with the same defaults wherever ours has one", () => {
      for (const [name, ours] of Object.entries(schema.nodes)) {
        const theirs = tiptap.nodes[name];
        expect(names(theirs?.spec.attrs ?? {}), name).toEqual(names(ours.spec.attrs ?? {}));
        for (const [attr, spec] of Object.entries(ours.spec.attrs ?? {})) {
          if ("default" in spec) expect(theirs?.spec.attrs?.[attr]?.default, `${name}.${attr}`).toEqual(spec.default);
        }
      }
      expect(names(tiptap.marks.link?.spec.attrs ?? {})).toEqual(["href"]);
    });

    it("renders every node exactly as our schema does", () => {
      const doc = schema.nodeFromJSON(generateDocument({ blocks: 60, seed: 2 }));
      doc.descendants((node) => {
        const theirs = tiptap.nodes[node.type.name];
        if (node.isText) return;
        const same = tiptap.nodeFromJSON(node.toJSON());
        expect(theirs?.spec.toDOM?.(same), node.type.name).toEqual(node.type.spec.toDOM?.(node));
      });
    });

    it("renders marks exactly as our schema does", () => {
      for (const [name, ours] of Object.entries(schema.marks)) {
        const attrs = name === "link" ? { href: "https://example.com" } : {};
        expect(tiptap.marks[name]?.spec.toDOM?.(tiptap.marks[name]!.create(attrs), true), name).toEqual(
          ours.spec.toDOM?.(ours.create(attrs), true),
        );
      }
    });

    // This checks the schemas agree on a large page, not speed: a busy CI runner has taken over 5 s.
    it("accepts the 5,000-block benchmark page", () => {
      const json = generateDocument({ blocks: 5000 });
      const node = tiptap.nodeFromJSON(json);
      expect(() => node.check()).not.toThrow();
      expect(node.toJSON()).toEqual(schema.nodeFromJSON(json).toJSON());
    }, 60_000);

    it("keeps marks out of code blocks, as ours does", () => {
      expect(tiptap.nodes["code"]?.allowsMarkType(tiptap.marks.bold!)).toBe(false);
    });
  });

  describe("negative", () => {
    it("rejects unknown nodes and marks, as ours does", () => {
      expect(() => tiptap.nodeFromJSON({ type: "doc", content: [{ type: "codeBlock" }] })).toThrow();
      expect(() =>
        tiptap.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "highlight" }] }] }] }),
      ).toThrow();
    });

    it("rejects invalid nesting, as ours does", () => {
      expect(() => tiptap.nodeFromJSON({ type: "doc", content: [{ type: "bulletList", content: [{ type: "paragraph" }] }] }).check()).toThrow();
      expect(() => tiptap.nodeFromJSON({ type: "doc", content: [] }).check()).toThrow();
    });

    it("cannot make attributes required (documented difference), so parseDoc remains the gate", () => {
      expect(tiptap.nodes["image"]?.spec.attrs?.["attachmentId"]).toEqual({ default: null });
      expect(() => tiptap.nodeFromJSON({ type: "doc", content: [{ type: "image" }] }).check()).not.toThrow();
    });

    it("does not render attributes on its own (rendered: false), so output can't drift from our toDOM", () => {
      const p = tiptap.nodeFromJSON({ type: "paragraph", attrs: { id: "b1" } });
      expect(tiptap.nodes["paragraph"]?.spec.toDOM?.(p)).toEqual(["p", { "data-id": "b1" }, 0]);
    });
  });

  describe("edge cases", () => {
    it("returns fresh, equivalent extension objects on every call", () => {
      const a = schemaExtensions();
      const b = schemaExtensions();
      expect(a.map((e) => e.name)).toEqual(b.map((e) => e.name));
      expect(a[0]).not.toBe(b[0]);
    });

    it("keeps our schema's order: doc first, nodes before marks", () => {
      const names = schemaExtensions().map((e) => e.name);
      expect(names[0]).toBe("doc");
      expect(names.indexOf("hardBreak")).toBeLessThan(names.indexOf("bold"));
    });

    it("accepts deep nesting (50 quotes) and the smallest valid page", () => {
      let node: Record<string, unknown> = { type: "paragraph", content: [{ type: "text", text: "deep" }] };
      for (let i = 0; i < 50; i++) node = { type: "quote", content: [node] };
      expect(() => tiptap.nodeFromJSON({ type: "doc", content: [node] }).check()).not.toThrow();
      expect(() => tiptap.nodeFromJSON({ type: "doc", content: [{ type: "paragraph" }] }).check()).not.toThrow();
    });

    it("keeps attribute values it has no default for when they are given", () => {
      const img = tiptap.nodeFromJSON({ type: "image", attrs: { attachmentId: "a1", width: 0 } });
      expect(img.attrs).toMatchObject({ attachmentId: "a1", width: 0, alt: "" });
    });

    it("parses pasted links the same way as our schema, including unsafe ones being dropped", () => {
      const rule = (tiptap.marks.link?.spec.parseDOM ?? [])[0] as { getAttrs?: (d: unknown) => unknown };
      const el = (href: string) => ({ getAttribute: () => href });
      expect(rule.getAttrs?.(el("https://e.com"))).toEqual({ href: "https://e.com" });
      expect(rule.getAttrs?.(el("javascript:alert(1)"))).toBe(false);
    });
  });
});
