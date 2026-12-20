import { decodeDoc, MAX_DEPTH, yDocToDoc } from "@workspace/editor";
import { describe, expect, it } from "vitest";
import { storedBody } from "./body.ts";
import { MAX_PAGE_BYTES } from "./gate.ts";

const read = (bytes: Uint8Array) => yDocToDoc(decodeDoc(bytes));
const paragraph = (text: string, id = "b1") => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });

describe("positive", () => {
  it("stores a document so it decodes back to the same content", () => {
    const doc = { type: "doc", content: [{ type: "heading", attrs: { id: "h", level: 2 }, content: [{ type: "text", text: "Notes" }] }, paragraph("hello")] };
    const decoded = read(storedBody(doc));
    expect(decoded.toJSON()).toEqual(doc);
  });

  it("keeps page links and attachments by id", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "pageLink", attrs: { id: "l", pageId: "pAbc" } },
        { type: "image", attrs: { id: "i", attachmentId: "a_0123456789abcdefgh", url: null, alt: "x", width: null } },
      ],
    };
    const json = read(storedBody(doc)).toJSON() as { content: Array<{ attrs: Record<string, unknown> }> };
    expect(json.content[0]!.attrs["pageId"]).toBe("pAbc");
    expect(json.content[1]!.attrs["attachmentId"]).toBe("a_0123456789abcdefgh");
  });
});

describe("negative", () => {
  it("refuses a block the schema doesn't have", () => {
    expect(() => storedBody({ type: "doc", content: [{ type: "script" }] })).toThrow();
  });

  it("refuses a link to a javascript: address", () => {
    const doc = { type: "doc", content: [{ type: "paragraph", attrs: { id: "p" }, content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }] };
    expect(() => storedBody(doc)).toThrow();
  });

  it("refuses a page larger than a page may grow to", () => {
    expect(() => storedBody({ type: "doc", content: [paragraph("x".repeat(500))] }, 100)).toThrow(/^page larger than 100 bytes$/);
  });

  it("refuses something that isn't a document", () => {
    expect(() => storedBody(null)).toThrow();
    expect(() => storedBody({ type: "paragraph" })).toThrow();
  });
});

describe("edge cases", () => {
  it("stores a page just within the limit, and refuses one just over", () => {
    const doc = { type: "doc", content: [paragraph("size me")] };
    // Each encoding has its own random client id, a varint of 1 to 5 bytes: the size moves by up to 4.
    const size = storedBody(doc).length;
    expect(storedBody(doc, size + 4).length).toBeLessThanOrEqual(size + 4);
    expect(() => storedBody(doc, size - 5)).toThrow(/^page larger than/);
  });

  it("stores a page of a million characters with no limit given, well under the default", () => {
    expect(MAX_PAGE_BYTES).toBeGreaterThan(1_000_000);
    const text = "y".repeat(1_000_000);
    expect(storedBody({ type: "doc", content: [paragraph(text)] }).length).toBeGreaterThan(1_000_000);
  });

  it("stores a document of one empty paragraph", () => {
    const doc = { type: "doc", content: [{ type: "paragraph", attrs: { id: "p" } }] };
    expect(read(storedBody(doc)).toJSON()).toEqual(doc);
  });

  it("keeps Unicode and very long text exactly", () => {
    const text = `${"é👍🏽中文 ".repeat(2_000)}end`;
    const decoded = read(storedBody({ type: "doc", content: [paragraph(text)] }));
    expect(decoded.textContent).toBe(text);
  });

  it("refuses a document nested past the deepest the editor allows", () => {
    let block: Record<string, unknown> = paragraph("deep");
    for (let i = 0; i < MAX_DEPTH + 1; i++) block = { type: "quote", attrs: { id: `q${i}` }, content: [block] };
    expect(() => storedBody({ type: "doc", content: [block] })).toThrow();
  });

  it("refuses two blocks with the same id, as the gate does", () => {
    expect(() => storedBody({ type: "doc", content: [paragraph("a", "same"), paragraph("b", "same")] })).toThrow();
  });
});
