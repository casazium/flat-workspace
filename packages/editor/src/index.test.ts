import { describe, expect, it } from "vitest";
import * as editor from "./index.ts";
import * as schemaModule from "./schema.ts";
import * as urlModule from "./url.ts";
import * as validateModule from "./validate.ts";
import * as yjsModule from "./yjs.ts";
import * as replaceModule from "./replace.ts";

describe("package entry point", () => {
  describe("positive", () => {
    it("exposes the schema, validation and Yjs body API", () => {
      expect(Object.keys(editor).sort()).toEqual(
        [
          "BODY",
          "DocumentError",
          "HEADING_LEVELS",
          "MAX_DEPTH",
          "MAX_LIST_START",
          "MENTION_KINDS",
          "anchorsAt",
          "rangesOf",
          "checkDepth",
          "checkNodeLocal",
          "checkTableWidths",
          "decodeDoc",
          "diffVersion",
          "docToYDoc",
          "emptyDoc",
          "encodeDoc",
          "isSafeUrl",
          "jsonToYDoc",
          "measureYjs",
          "parseDoc",
          "replaceBody",
          "schema",
          "schemaFingerprint",
          "TABLE_ALIGNS",
          "yDocToDoc",
          "commentFromText",
          "commentLength",
          "commentMentions",
          "commentSchema",
          "commentText",
          "commentToText",
          "MAX_COMMENT_CHARS",
          "MAX_COMMENT_PARAGRAPHS",
          "parseComment",
        ].sort(),
      );
    });

    it("reads a comment through the public API alone", () => {
      expect(editor.commentText(editor.parseComment(editor.commentFromText("hi there").toJSON()))).toBe("hi there");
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

  describe("edge cases", () => {
    it("re-exports the same function and object identities as the source modules (no wrappers or copies)", () => {
      expect(editor.isSafeUrl).toBe(urlModule.isSafeUrl);
      expect(editor.isSafeUrl).toBe(validateModule.isSafeUrl);
      expect(editor.parseDoc).toBe(validateModule.parseDoc);
      expect(editor.DocumentError).toBe(validateModule.DocumentError);
      expect(editor.schema).toBe(schemaModule.schema);
      expect(editor.yDocToDoc).toBe(yjsModule.yDocToDoc);
      expect(editor.replaceBody).toBe(replaceModule.replaceBody);
    });

    it("exposes the exact constant values", () => {
      expect(editor.BODY).toBe("body");
      expect(editor.HEADING_LEVELS).toEqual([1, 2, 3]);
      expect(editor.TABLE_ALIGNS).toEqual(["left", "center", "right"]);
      expect(editor.MENTION_KINDS).toEqual(["user", "page", "date"]);
    });

    it("returns the same module namespace when imported again", async () => {
      const again = await import("./index.ts");
      expect(again).toBe(editor);
    });

    it("has a read-only namespace: assigning an export throws", () => {
      expect(() => {
        (editor as unknown as Record<string, unknown>)["parseDoc"] = () => null;
      }).toThrow(TypeError);
      expect(editor.parseDoc).toBe(validateModule.parseDoc);
    });

    it("does not leak the stats helpers either (they live under ./stats)", () => {
      expect(["percentile", "summarize", "round", "rng", "MAX_BLOCKS"].filter((name) => name in editor)).toEqual([]);
    });

    it("round-trips an empty page through the public API alone", () => {
      const bytes = editor.encodeDoc(editor.docToYDoc(editor.emptyDoc()));
      expect(editor.yDocToDoc(editor.decodeDoc(bytes)).toJSON()).toEqual({ type: "doc", content: [{ type: "paragraph", attrs: { id: null } }] });
    });

    it("round-trips emoji and RTL text through the public API alone", () => {
      const text = "שלום 👋🏽 مرحبا";
      const json = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
      expect(editor.yDocToDoc(editor.decodeDoc(editor.encodeDoc(editor.jsonToYDoc(json)))).textContent).toBe(text);
    });

    it("throws the exported DocumentError class, so callers can catch it by instanceof", () => {
      expect(() => editor.parseDoc({ type: "doc", content: [] })).toThrow(editor.DocumentError);
      expect(() => editor.decodeDoc()).toThrow(editor.DocumentError);
    });
  });
});
