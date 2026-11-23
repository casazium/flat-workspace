import { isForbiddenNameChar, PropertyNameInput } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { isWritableName } from "./lexer.ts";
import { LIMITS, MAX_STORED_UNITS } from "./limits.ts";
import { parseFormula } from "./parser.ts";

const BRACKETS = new Set([0x5b, 0x5d]);
const isSurrogate = (codePoint: number) => codePoint >= 0xd800 && codePoint <= 0xdfff;

describe("schema and lexer parity", () => {
  describe("positive", () => {
    it("the lexer accepts every code point the schema allows inside a name", () => {
      // Hundreds of code points per reference, so this is thousands of parses rather than a million.
      let chunk = "";
      let checked = 0;
      const flush = () => {
        if (chunk !== "" && !parseFormula(`[x${chunk}]`).ok) throw new Error(`rejected a code point in ${[...chunk].map((c) => c.codePointAt(0)!.toString(16)).join(" ")}`);
        chunk = "";
      };
      for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
        if (BRACKETS.has(codePoint) || isSurrogate(codePoint) || isForbiddenNameChar(codePoint)) continue;
        chunk += String.fromCodePoint(codePoint);
        checked++;
        if (chunk.length >= LIMITS.referenceUnits - 4) flush();
      }
      flush();
      expect(checked).toBeGreaterThan(1_000_000);
    }, 60_000);

    it("shares the stored-source limit with the schema", () => {
      expect(MAX_STORED_UNITS).toBe(40_000);
    });
  });

  describe("negative", () => {
    it("the lexer and the write schema both reject every forbidden code point", () => {
      let forbidden = 0;
      for (let codePoint = 0; codePoint <= 0x10ffff; codePoint += 1) {
        if (isSurrogate(codePoint) || !isForbiddenNameChar(codePoint)) continue;
        forbidden++;
        const char = String.fromCodePoint(codePoint);
        if (parseFormula(`[x${char}y]`).ok) throw new Error(`lexer accepted ${codePoint.toString(16)}`);
        if (PropertyNameInput.safeParse(`x${char}y`).success) throw new Error(`schema accepted ${codePoint.toString(16)}`);
      }
      expect(forbidden).toBeGreaterThan(1_000);
    }, 60_000);
  });

  describe("edge cases", () => {
    it("brackets are valid in a name and must be escaped in a reference", () => {
      expect(PropertyNameInput.safeParse("a]b[c").success).toBe(true);
      expect(isWritableName("a]b[c")).toBe(true);
      expect(parseFormula("[a]b[c]").ok).toBe(false);
      expect(parseFormula("[a]]b[[c]").ok).toBe(true);
    });

    it("surrogates are refused by both", () => {
      expect(parseFormula(`[x${String.fromCharCode(0xd800)}y]`).ok).toBe(false);
      expect(PropertyNameInput.safeParse(`x${String.fromCharCode(0xd800)}y`).success).toBe(false);
    });
  });
});
