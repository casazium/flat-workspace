import { describe, expect, it } from "vitest";
import { sha256 as browser } from "./hash.browser.ts";
import { sha256 as node } from "./hash.ts";

describe("positive", () => {
  it("gives the known SHA-256 of text and bytes, the same on both hosts", () => {
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(node("abc")).toBe(abc);
    expect(browser("abc")).toBe(abc);
    expect(browser(new Uint8Array([0x61, 0x62, 0x63]))).toBe(abc);
  });

  it("agrees with Node on Unicode text, NFC and NFD alike", () => {
    for (const text of ["é", "é", "日本語のページ", "👩‍💻 emoji", " nbsp​zwsp"]) expect(browser(text)).toBe(node(text));
  });
});

describe("negative", () => {
  it("hashes a lone surrogate as U+FFFD, as Node does, rather than failing", () => {
    for (const text of ["\ud800", "a\udc00b", "\ud83d"]) {
      expect(browser(text)).toBe(node(text));
      expect(browser(text)).toBe(browser(text.replace(/[\ud800-\udfff]/g, "�")));
    }
  });

  it("tells text and the same characters' bytes in another encoding apart", () => {
    expect(browser("é")).not.toBe(browser(new Uint8Array([0xe9])));
  });
});

describe("edge cases", () => {
  it("agrees on empty input, a NUL, and a long input", () => {
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(browser("")).toBe(empty);
    expect(browser(new Uint8Array())).toBe(empty);
    expect(browser("\0")).toBe(node("\0"));
    const long = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    expect(browser(long)).toBe(node(long));
  });
});
