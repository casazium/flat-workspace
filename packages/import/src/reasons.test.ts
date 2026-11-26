import { describe, expect, it } from "vitest";
import { because, plainReason, REASONS, type ReasonCode } from "./reasons.ts";

const CODES = Object.keys(REASONS) as ReasonCode[];

describe("report reason codes", () => {
  describe("positive", () => {
    it("gives every code a plain sentence a team can read", () => {
      for (const code of CODES) {
        const plain = plainReason(code);
        expect(plain, code).toMatch(/^[A-Z].*[.]$/);
        expect(plain, code).not.toMatch(/\$\{|undefined|null/);
      }
    });

    it("keeps each stored reason's text as it was before codes", () => {
      expect(because("raw-html")).toEqual({ code: "raw-html", text: "raw HTML kept as text" });
      expect(because("heading-level", { level: 5 })).toEqual({ code: "heading-level", text: "level 5 became level 3" });
      expect(because("formula-text", { count: 4 }).text).toBe("4 cells look like spreadsheet formulas and stay text");
      expect(because("file-kept-as-text", { cause: "parsing timed out" }).text).toBe("parsing timed out; source kept as text");
    });
  });

  describe("negative", () => {
    it("keeps a raw error message out of the plain sentence", () => {
      const reason = because("parse-error", { message: "Unexpected token < at 3:14" });
      expect(reason.text).toBe("Unexpected token < at 3:14");
      expect(plainReason(reason.code)).not.toContain("Unexpected");
    });

    it("has no two codes with the same stored text and different plain sentences, so grouping by text can't hide one", () => {
      const byText = new Map<string, Set<string>>();
      for (const code of CODES) {
        if (REASONS[code].text.length > 0) {
          let text: string;
          try {
            text = (REASONS[code].text as () => string)();
          } catch {
            continue;
          }
          if (text.includes("undefined")) continue;
          const plains = byText.get(text) ?? new Set();
          plains.add(plainReason(code));
          byText.set(text, plains);
        }
      }
      // "row longer than the header" is reported both on the header and on rows, with sentences for each place.
      expect([...byText].filter(([text, plains]) => plains.size > 1 && text !== "row longer than the header").map(([text]) => text)).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("cuts very long parameterized reasons as before", () => {
      expect(because("page-build-failed", { message: "x".repeat(500) }).text).toHaveLength(200);
      expect(because("yaml-invalid", { message: "y".repeat(500) }).text).toHaveLength(200);
    });

    it("accepts empty and unusual parameters", () => {
      expect(because("delimiter-unsure", { note: "" }).text).toBe("");
      expect(because("yaml-tag", { tag: "!ruby/object" }).text).toBe("tag !ruby/object kept as its source text");
      expect(because("list-numbering-changed", { start: 0 }).text).toBe("numbering changed: 0 is out of range");
    });
  });
});
