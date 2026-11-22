import { describe, expect, it } from "vitest";
import { DocumentError, isSafeUrl, parseDoc } from "./validate.ts";

const p = (text = "x", extra: Record<string, unknown> = {}) => ({ type: "paragraph", content: [{ type: "text", text, ...extra }], ...{} });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const rejects = (json: unknown, message: RegExp) => expect(() => parseDoc(json)).toThrow(message);

describe("isSafeUrl", () => {
  describe("positive", () => {
    it.each([["https://example.com"], ["http://example.com/a?b=c#d"], ["mailto:team@example.com"], ["HTTPS://EXAMPLE.COM"]])(
      "accepts %s",
      (url) => {
        expect(isSafeUrl(url)).toBe(true);
      },
    );
  });

  describe("negative", () => {
    it.each([
      ["javascript:alert(1)"],
      ["JavaScript:alert(1)"],
      ["data:text/html,<script>1</script>"],
      ["vbscript:x"],
      ["file:///etc/passwd"],
      ["/relative/path"],
      ["example.com"],
      [""],
      [" https://example.com"],
      ["https://example.com "],
      ["http://"],
      [null],
      [undefined],
      [42],
    ])("rejects %j", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });
  });
});

describe("parseDoc", () => {
  describe("positive", () => {
    it("accepts a document with one empty paragraph", () => {
      expect(parseDoc(doc({ type: "paragraph" })).childCount).toBe(1);
    });

    it("accepts every block type with valid attributes", () => {
      const full = doc(
        { type: "heading", attrs: { id: "h", level: 3 }, content: [{ type: "text", text: "T" }] },
        { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p()] }] },
        { type: "todo", attrs: { checked: true }, content: [p(), { type: "bulletList", content: [{ type: "listItem", content: [p()] }] }] },
        { type: "callout", attrs: { icon: null }, content: [p()] },
        { type: "image", attrs: { attachmentId: "a1" } },
        { type: "file", attrs: { attachmentId: "a2", name: "f.pdf" } },
        { type: "pageLink", attrs: { pageId: "pg1" } },
        { type: "linkCard", attrs: { url: "https://example.com" } },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "see ", marks: [{ type: "link", attrs: { href: "mailto:a@b.co" } }] },
            { type: "mention", attrs: { kind: "page", targetId: "pg1" } },
            { type: "hardBreak" },
            { type: "mention", attrs: { kind: "date", targetId: "2026-11-22" } },
          ],
        },
      );
      expect(parseDoc(full).childCount).toBe(9);
    });

    it("allows many unassigned (null) ids", () => {
      expect(parseDoc(doc(p(), p(), p())).childCount).toBe(3);
    });

    it("accepts unique ids at any depth", () => {
      const nested = doc({ type: "quote", attrs: { id: "q" }, content: [{ ...p(), attrs: { id: "inner" } }] }, { ...p(), attrs: { id: "outer" } });
      expect(parseDoc(nested).childCount).toBe(2);
    });
  });

  describe("negative", () => {
    it.each([[null], [undefined], ["doc"], [[]], [7]])("rejects the non-object %j", (json) => {
      rejects(json, /must be a JSON object/);
    });

    it("rejects unknown node types and marks", () => {
      rejects(doc({ type: "whiteboard" }), /invalid document/);
      rejects(doc(p("x", { marks: [{ type: "highlight" }] })), /invalid document/);
    });

    it("rejects a document with no blocks and a non-doc top node", () => {
      rejects({ type: "doc", content: [] }, /invalid document/);
      rejects(p(), /top node must be doc/);
    });

    it("rejects invalid nesting", () => {
      rejects(doc({ type: "bulletList", content: [p()] }), /invalid document/);
    });

    it("rejects duplicate block ids, including across nesting", () => {
      rejects(doc({ ...p(), attrs: { id: "x" } }, { ...p(), attrs: { id: "x" } }), /duplicate block id "x"/);
      rejects(doc({ type: "quote", attrs: { id: "x" }, content: [{ ...p(), attrs: { id: "x" } }] }), /duplicate/);
    });

    it.each([[""], [5], [true]])("rejects the block id %j", (id) => {
      rejects(doc({ ...p(), attrs: { id } }), /id must be a non-empty string or null/);
    });

    it.each([[0], [4], ["2"], [null]])("rejects heading level %j", (level) => {
      rejects(doc({ type: "heading", attrs: { level } }), /level must be one of 1, 2, 3/);
    });

    it.each([[0], [-1], [1.5], ["2"]])("rejects ordered list start %j", (start) => {
      rejects(doc({ type: "orderedList", attrs: { start }, content: [{ type: "listItem", content: [p()] }] }), /start must be a positive integer/);
    });

    it("rejects a non-boolean todo state", () => {
      rejects(doc({ type: "todo", attrs: { checked: "yes" }, content: [p()] }), /checked must be a boolean/);
    });

    it("rejects missing or empty references", () => {
      rejects(doc({ type: "image", attrs: { attachmentId: "" } }), /attachmentId is required/);
      rejects(doc({ type: "file", attrs: { attachmentId: 3, name: "f" } }), /attachmentId is required/);
      rejects(doc({ type: "file", attrs: { attachmentId: "a", name: "" } }), /name is required/);
      rejects(doc({ type: "pageLink", attrs: { pageId: "" } }), /pageId is required/);
    });

    it("rejects nodes whose attrs object is omitted entirely (ProseMirror fills nulls)", () => {
      rejects(doc({ type: "image" }), /attachmentId is required/);
      rejects(doc({ type: "file" }), /attachmentId is required/);
      rejects(doc({ type: "pageLink" }), /pageId is required/);
      rejects(doc({ type: "linkCard" }), /url must be/);
      rejects(doc({ type: "paragraph", content: [{ type: "mention" }] }), /kind must be one of/);
      rejects(doc(p("x", { marks: [{ type: "link" }] })), /link href must be/);
    });

    it("rejects unsafe link-card URLs and link hrefs", () => {
      rejects(doc({ type: "linkCard", attrs: { url: "javascript:alert(1)" } }), /url must be/);
      rejects(doc(p("x", { marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] })), /link href must be/);
      rejects(doc(p("x", { marks: [{ type: "link", attrs: { href: "data:text/html,x" } }] })), /link href must be/);
    });

    it("rejects bad mentions", () => {
      const mention = (attrs: Record<string, unknown>) => doc({ type: "paragraph", content: [{ type: "mention", attrs }] });
      rejects(mention({ kind: "team", targetId: "t" }), /kind must be one of user, page, date/);
      rejects(mention({ kind: "user", targetId: "" }), /targetId is required/);
    });

    it("reports the path of the bad node", () => {
      try {
        parseDoc(doc(p(), { type: "quote", content: [p(), { type: "heading", attrs: { level: 9 } }] }));
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DocumentError);
        expect((error as Error).message).toBe("doc/1/1 (heading): level must be one of 1, 2, 3");
        expect((error as Error).name).toBe("DocumentError");
      }
    });
  });
});
