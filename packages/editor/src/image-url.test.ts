import { describe, expect, it } from "vitest";
import { parseDoc, schema } from "./index.ts";
import { isWebUrl } from "./validate.ts";

/** Images by URL (M1 plan, step 7): an image holds an attachment or an http(s) URL, exactly one. */
const doc = (attrs: Record<string, unknown>) => ({ type: "doc", content: [{ type: "image", attrs: { id: "b_i", ...attrs } }] });

describe("positive", () => {
  it("accepts an image from an https or http URL, with alt text and a width", () => {
    for (const url of ["https://images.example.test/a.png", "http://example.test/b.jpg?size=2#x"]) {
      const node = parseDoc(doc({ url, alt: "A chart", width: 640 })).firstChild!;
      expect(node.attrs).toMatchObject({ url, attachmentId: null, alt: "A chart", width: 640 });
    }
  });

  it("renders a URL image with no referrer, lazily, and an attachment image without a src", () => {
    const spec = schema.nodes["image"]!.spec.toDOM!(parseDoc(doc({ url: "https://e.test/a.png", alt: "x" })).firstChild!) as unknown as unknown[];
    expect(spec[0]).toBe("figure");
    expect(spec[2]).toEqual(["img", { src: "https://e.test/a.png", alt: "x", referrerpolicy: "no-referrer", loading: "lazy", decoding: "async" }]);
    const attached = schema.nodes["image"]!.spec.toDOM!(parseDoc(doc({ attachmentId: "att_1" })).firstChild!) as unknown as unknown[];
    expect(attached).toHaveLength(2);
    expect(attached[1]).toMatchObject({ "data-attachment": "att_1" });
  });
});

describe("negative", () => {
  it("refuses unsafe and non-web URLs", () => {
    for (const url of ["javascript:alert(1)", "data:image/png;base64,AAAA", "mailto:a@b.test", "ftp://e.test/a.png", "//e.test/a.png", "/a.png", "https://user:pw@e.test/a.png", "https://e.test/a b.png", ""]) {
      expect(() => parseDoc(doc({ url })), url).toThrow(/url must be an http or https URL|attachmentId is required/);
    }
  });

  it("refuses an image with both an attachment and a URL, or with neither", () => {
    expect(() => parseDoc(doc({ url: "https://e.test/a.png", attachmentId: "att_1" }))).toThrow("not both");
    expect(() => parseDoc(doc({}))).toThrow("attachmentId is required, or a url");
    expect(() => parseDoc(doc({ url: null, attachmentId: null }))).toThrow("attachmentId is required");
  });

  it("refuses a URL image with a bad width or alt", () => {
    expect(() => parseDoc(doc({ url: "https://e.test/a.png", width: -1 }))).toThrow("width");
    expect(() => parseDoc(doc({ url: "https://e.test/a.png", alt: 3 }))).toThrow("alt must be a string");
  });
});

describe("edge cases", () => {
  it("treats only http and https as web URLs, in any letter case", () => {
    expect(isWebUrl("HTTPS://E.TEST/A.PNG")).toBe(true);
    expect(isWebUrl("mailto:a@b.test")).toBe(false);
    expect(isWebUrl(42)).toBe(false);
  });

  it("keeps a very long URL and Unicode alt text, and a zero width", () => {
    const url = `https://e.test/${"a".repeat(4000)}.png`;
    expect(parseDoc(doc({ url, alt: "图表 📈", width: 0 })).firstChild!.attrs).toMatchObject({ url, alt: "图表 📈", width: 0 });
  });
});
