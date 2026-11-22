import { describe, expect, it } from "vitest";
import * as editor from "./index.ts";

describe("package entry point", () => {
  describe("positive", () => {
    it("exposes the schema, validation and Yjs body API", () => {
      expect(Object.keys(editor).sort()).toEqual(
        [
          "BODY",
          "DocumentError",
          "HEADING_LEVELS",
          "MENTION_KINDS",
          "decodeDoc",
          "docToYDoc",
          "emptyDoc",
          "encodeDoc",
          "isSafeUrl",
          "jsonToYDoc",
          "measureYjs",
          "parseDoc",
          "schema",
          "yDocToDoc",
        ].sort(),
      );
    });

    it("round-trips through the public API alone", () => {
      const json = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] };
      expect(editor.yDocToDoc(editor.decodeDoc(editor.encodeDoc(editor.jsonToYDoc(json)))).textContent).toBe("hi");
    });
  });

  describe("negative", () => {
    it("does not expose editor-specific (TipTap or Lexical) types: the stored format is ours", () => {
      const names = Object.keys(editor).join(" ").toLowerCase();
      expect(names).not.toMatch(/tiptap|lexical|extension/);
    });

    it("does not expose the fixture generator from the main entry (it lives under ./fixtures)", () => {
      expect("generateDocument" in editor).toBe(false);
    });
  });
});
