import { isValidPropertyName, MAX_PROPERTY_NAME_UNITS, Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { readCsv } from "./readers/csv.ts";
import { sanitizeName, withSuffix } from "./readers/names.ts";

const namesOf = (csv: string) => readCsv(csv, "t.csv").columns.map((c) => c.property.name);
const headerItems = (csv: string) => readCsv(csv, "t.csv").report.filter((i) => i.construct === "header");

describe("column name sanitizer", () => {
  describe("positive", () => {
    it.each([["Name"], ["Unit price"], ["Café"], ["価格"], ["👩\u200D💻"], ["[#x]"]])("keeps the valid name %s", (name) => {
      expect(sanitizeName(name)).toBe(name);
    });

    it("trims surrounding whitespace", () => {
      expect(sanitizeName("  Status  ")).toBe("Status");
    });

    it("gives property ids in the stored shape and valid names", () => {
      const db = readCsv('"Postal\nCode",b\n1,2\n', "t.csv");
      for (const column of db.columns) {
        expect(column.property.id).toMatch(/^p_[0-9a-f]{24}$/);
        expect(isValidPropertyName(column.property.name)).toBe(true);
        expect(Property.parse(column.property).name).toBe(column.property.name);
      }
    });

    it("does not report a name that only lost surrounding whitespace", () => {
      expect(headerItems("  a  ,b\n1,2\n")).toEqual([]);
    });
  });

  describe("negative", () => {
    it.each([
      ["a newline", "Postal\nCode", "Postal Code"],
      ["CRLF", "a\r\nb", "a  b"],
      ["a tab", "a\tb", "a b"],
      ["NEL", "a\u0085b", "a b"],
      ["a line separator", "a\u2028b", "a b"],
      ["a bidi override", "a\u202Eb", "ab"],
      ["a zero-width space", "a\u200Bb", "ab"],
      ["a soft hyphen", "a\u00ADb", "ab"],
      ["NUL, which becomes a replacement character", "a\0b", "a\uFFFDb"],
      ["a lone surrogate", "a\uD800b", "a\uFFFDb"],
    ])("repairs %s", (_label, header, expected) => {
      expect(sanitizeName(header)).toBe(expected);
    });

    it.each([["\u200B"], ["\u200D"], ["\u0301"], ["\u2800"], ["\u202E\u200B"], ["   "], [""]])("finds nothing visible in %j", (header) => {
      expect(sanitizeName(header)).toBe("");
    });

    it("reports a changed name and keeps the original", () => {
      const items = headerItems('"a\u200Bb",c\n1,2\n');
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ outcome: "approximate", reason: "column name adjusted", preserved: ["a\u200Bb"] });
    });

    it("names an invisible header by position and reports it", () => {
      expect(namesOf('"\u200D",b\n1,2\n')).toEqual(["Column 1", "b"]);
      expect(headerItems('"\u200D",b\n1,2\n')[0]).toMatchObject({ reason: "column name has no visible characters", preserved: ["\u200D"] });
    });
  });

  describe("edge cases", () => {
    it("strips before normalizing, so a removed character can't leave a decomposed name", () => {
      const name = sanitizeName("e\u200B\u0301");
      expect(name).toBe("é");
      expect(isValidPropertyName(name)).toBe(true);
    });

    it("cuts at the limit, and trims again if the cut lands after a space", () => {
      expect(sanitizeName("a".repeat(300))).toHaveLength(MAX_PROPERTY_NAME_UNITS);
      expect(sanitizeName(`${"a".repeat(255)} b`)).toBe("a".repeat(255));
    });

    it("never splits a surrogate pair at the limit", () => {
      const name = sanitizeName(`a${"😀".repeat(200)}`);
      expect(name).toHaveLength(MAX_PROPERTY_NAME_UNITS - 1);
      expect(isValidPropertyName(name)).toBe(true);
    });

    it("keeps a duplicate's suffix inside the limit", () => {
      const long = "a".repeat(400);
      const names = namesOf(`${long},${long},${long}\n1,2,3\n`);
      expect(new Set(names).size).toBe(3);
      for (const name of names) expect(isValidPropertyName(name)).toBe(true);
      expect(names[1]).toBe(`${"a".repeat(252)} (2)`);
    });

    it("trims the base when the suffix cut lands after a space", () => {
      expect(withSuffix(`${"a".repeat(251)} ${"b".repeat(4)}`, 2)).toBe(`${"a".repeat(251)} (2)`);
    });

    it("doesn't split a surrogate pair when making room for a suffix", () => {
      const name = withSuffix("😀".repeat(128), 2);
      expect(name.isWellFormed()).toBe(true);
      expect(name.length).toBeLessThanOrEqual(MAX_PROPERTY_NAME_UNITS);
    });

    it("de-duplicates on the repaired name", () => {
      expect(namesOf('"a\u200Bb",ab\n1,2\n')).toEqual(["ab", "ab (2)"]);
    });

    it("avoids a suffix that is already taken, and a generated name that collides", () => {
      expect(namesOf("a,a (2),a\n1,2,3\n")).toEqual(["a", "a (2)", "a (3)"]);
      expect(namesOf('Column 2,"\u200D"\n1,2\n')).toEqual(["Column 2", "Column 2 (2)"]);
    });

    it("always produces valid unique names from hostile headers", () => {
      const parts = ["a", " ", "\n", "\u200B", "\u200D", "\u0301", "e", "😀", "\uD800", "\0", "\u202E", "#", "]", "\u2800"];
      let seed = 12345;
      const next = (n: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      let columns = 0;
      for (let run = 0; run < 300; run++) {
        const header = Array.from({ length: 1 + next(5) }, () => {
          const cell = Array.from({ length: next(8) }, () => parts[next(parts.length)]).join("").repeat(next(3) === 0 ? 60 : 1);
          return `"${cell}"`;
        });
        const names = namesOf(`${header.join(",")}\n`);
        expect(new Set(names).size).toBe(names.length);
        for (const name of names) expect(isValidPropertyName(name), JSON.stringify(name)).toBe(true);
        columns += names.length;
      }
      expect(columns).toBeGreaterThan(300);
    });
  });
});
