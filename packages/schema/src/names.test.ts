import { describe, expect, it } from "vitest";
import { isForbiddenNameChar, isValidPropertyName, MAX_PROPERTY_NAME_UNITS } from "./names.ts";

describe("property names", () => {
  describe("positive", () => {
    it.each([
      ["a plain name", "Unit price"],
      ["digits", "2026"],
      ["punctuation only", "?"],
      ["a symbol", "$"],
      ["brackets and a hash", "[#total]"],
      ["accents in NFC", "Café"],
      ["CJK", "価格"],
      ["Arabic", "السعر"],
      ["an emoji", "🚀"],
      ["an emoji joined with ZWJ", "👩\u200D💻"],
      ["an emoji with a variation selector", "❤\uFE0F"],
      ["a Persian word with ZWNJ", "می\u200Cخواهم"],
      ["a non-breaking space inside", "a\u00A0b"],
    ])("accepts %s", (_label, name) => {
      expect(isValidPropertyName(name)).toBe(true);
    });

    it.each([
      ["a letter", 0x41],
      ["a space", 0x20],
      ["ZWNJ", 0x200c],
      ["ZWJ", 0x200d],
      ["a variation selector", 0xfe0f],
      ["a supplementary variation selector", 0xe0100],
      ["a Mongolian variation selector", 0x180b],
      ["an emoji", 0x1f680],
    ])("does not forbid %s", (_label, codePoint) => {
      expect(isForbiddenNameChar(codePoint)).toBe(false);
    });
  });

  describe("negative", () => {
    it.each([
      ["empty", ""],
      ["a space", " "],
      ["leading space", " a"],
      ["trailing space", "a "],
      ["a tab", "a\tb"],
      ["a newline", "a\nb"],
      ["NUL", "a\0b"],
      ["a lone high surrogate", "a\uD800"],
      ["a lone low surrogate", "\uDC00a"],
      ["decomposed text", "Cafe\u0301"],
      ["a zero-width space", "a\u200Bb"],
      ["a soft hyphen", "a\u00ADb"],
      ["a right-to-left override", "a\u202Eb"],
      ["a byte order mark", "a\uFEFFb"],
      ["a line separator", "a\u2028b"],
      ["a language tag", "a\u{E0001}"],
    ])("rejects %s", (_label, name) => {
      expect(isValidPropertyName(name)).toBe(false);
    });

    it.each([
      ["NUL", 0x00],
      ["DEL", 0x7f],
      ["C1 control", 0x85],
      ["high surrogate", 0xd800],
      ["low surrogate", 0xdfff],
      ["ZWSP", 0x200b],
      ["LRM", 0x200e],
      ["RLM", 0x200f],
      ["ALM", 0x061c],
      ["LRE", 0x202a],
      ["RLO", 0x202e],
      ["LRI", 0x2066],
      ["PDI", 0x2069],
      ["word joiner", 0x2060],
      ["BOM", 0xfeff],
      ["line separator", 0x2028],
      ["paragraph separator", 0x2029],
      ["soft hyphen", 0xad],
      ["combining grapheme joiner", 0x34f],
    ])("forbids %s", (_label, codePoint) => {
      expect(isForbiddenNameChar(codePoint)).toBe(true);
    });

    it.each([
      ["only ZWJ", "\u200D"],
      ["only ZWNJ", "\u200C"],
      ["only a variation selector", "\uFE0F"],
      ["only a combining mark", "\u0301"],
      ["Hangul filler", "\u3164"],
      ["braille blank", "\u2800"],
      ["object replacement", "\uFFFC"],
      ["musical null notehead", "\u{1D159}"],
      ["joiners around a variation selector", "\u200D\uFE0F\u200C"],
    ])("rejects a name with no visible character: %s", (_label, name) => {
      expect(isValidPropertyName(name)).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("accepts the maximum length and rejects one unit more", () => {
      expect(isValidPropertyName("a".repeat(MAX_PROPERTY_NAME_UNITS))).toBe(true);
      expect(isValidPropertyName("a".repeat(MAX_PROPERTY_NAME_UNITS + 1))).toBe(false);
    });

    it("counts a surrogate pair as two units", () => {
      expect(isValidPropertyName("😀".repeat(128))).toBe(true);
      expect(isValidPropertyName(`a${"😀".repeat(128)}`)).toBe(false);
    });

    it("accepts a blank-rendering character beside a visible one only if it isn't forbidden", () => {
      expect(isValidPropertyName("a\u2800")).toBe(true);
      expect(isValidPropertyName("a\u3164")).toBe(false); // Hangul filler is default-ignorable
    });

    it("gives the same answer when asked twice, so no regular expression keeps state", () => {
      for (let i = 0; i < 3; i++) {
        expect(isForbiddenNameChar(0x200b)).toBe(true);
        expect(isValidPropertyName("name")).toBe(true);
      }
    });

    it("classifies every Unicode code point without throwing, and forbids all surrogates and controls", () => {
      let forbidden = 0;
      for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
        const result = isForbiddenNameChar(codePoint);
        if (result) forbidden++;
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) expect(result).toBe(true);
        if (codePoint < 0x20) expect(result).toBe(true);
      }
      expect(forbidden).toBeGreaterThan(2048 + 32);
      expect(forbidden).toBeLessThan(10_000);
    }, 30_000);
  });
});
