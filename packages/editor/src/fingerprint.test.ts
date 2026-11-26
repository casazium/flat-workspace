import { Schema } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import { schemaFingerprint } from "./fingerprint.ts";
import { schema } from "./schema.ts";

const tiny = (nodes: Record<string, object>, marks: Record<string, object> = {}) => new Schema({ nodes: { doc: { content: "block*" }, text: { group: "inline" }, ...nodes }, marks });

describe("positive", () => {
  it("is short, stable and the same each time for our schema", () => {
    expect(schemaFingerprint()).toMatch(/^[0-9a-z]{1,7}$/);
    expect(schemaFingerprint()).toBe(schemaFingerprint(schema));
  });
});

describe("negative", () => {
  it("changes when a node, an attribute, a default, a content expression or a mark changes", () => {
    const base = tiny({ paragraph: { group: "block", content: "inline*", attrs: { id: { default: null } } } });
    const variants = [
      tiny({ paragraph: { group: "block", content: "inline*", attrs: { id: { default: null }, align: { default: "left" } } } }),
      tiny({ paragraph: { group: "block", content: "inline*", attrs: { id: { default: "x" } } } }),
      tiny({ paragraph: { group: "block", content: "text*", attrs: { id: { default: null } } } }),
      tiny({ paragraph: { group: "block", content: "inline*", attrs: { id: {} } } }),
      tiny({ paragraph: { group: "block", content: "inline*", attrs: { id: { default: null } } } }, { bold: {} }),
      tiny({ para: { group: "block", content: "inline*", attrs: { id: { default: null } } } }),
    ];
    for (const variant of variants) expect(schemaFingerprint(variant)).not.toBe(schemaFingerprint(base));
  });
});

describe("edge cases", () => {
  it("ignores how nodes render, which doesn't change what is stored", () => {
    const a = tiny({ paragraph: { group: "block", content: "inline*", toDOM: () => ["p", 0] } });
    const b = tiny({ paragraph: { group: "block", content: "inline*", toDOM: () => ["div", 0] } });
    expect(schemaFingerprint(a)).toBe(schemaFingerprint(b));
  });
});
