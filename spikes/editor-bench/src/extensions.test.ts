import { getSchema } from "@tiptap/core";
import { schema } from "@workspace/editor";
import { generateDocument } from "@workspace/editor/fixtures";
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

    it("accepts the 5,000-block benchmark page", () => {
      const json = generateDocument({ blocks: 5000 });
      expect(() => tiptap.nodeFromJSON(json).check()).not.toThrow();
      expect(tiptap.nodeFromJSON(json).toJSON()).toEqual(schema.nodeFromJSON(json).toJSON());
    });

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
});
