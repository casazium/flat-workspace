import { describe, expect, it } from "vitest";
import { FormulaDefinition, Property, PropertyId, PropertyName, PropertyNameInput } from "./index.ts";

const id = `p_${"a".repeat(22)}`;
const definition = {
  propertyId: id,
  databaseId: "db1",
  languageVersion: 1,
  source: "1+1",
  rev: 0,
  disabled: false,
  updatedBy: "member1",
  updatedAt: "2026-11-23T10:00:00.000Z",
};
const char = (codePoint: number) => String.fromCodePoint(codePoint);

describe("FormulaDefinition", () => {
  describe("positive", () => {
    it("accepts a complete definition unchanged", () => {
      expect(FormulaDefinition.parse(definition)).toEqual(definition);
    });

    it("accepts an empty source, meaning no formula yet", () => {
      expect(FormulaDefinition.parse({ ...definition, source: "" }).source).toBe("");
    });

    it("accepts a disabled definition with no recorded writer", () => {
      expect(FormulaDefinition.parse({ ...definition, disabled: true, updatedBy: null })).toMatchObject({ disabled: true, updatedBy: null });
    });
  });

  describe("negative", () => {
    it.each(["propertyId", "databaseId", "languageVersion", "source", "rev", "disabled", "updatedBy", "updatedAt"])("requires %s, with no default", (key) => {
      const input: Record<string, unknown> = { ...definition };
      delete input[key];
      expect(FormulaDefinition.safeParse(input).success).toBe(false);
    });

    it.each([
      ["a malformed property id", { propertyId: "p1" }],
      ["a blank database id", { databaseId: " " }],
      ["language version 0", { languageVersion: 0 }],
      ["a negative language version", { languageVersion: -1 }],
      ["a fractional language version", { languageVersion: 1.5 }],
      ["a negative rev", { rev: -1 }],
      ["a fractional rev", { rev: 0.5 }],
      ["a non-boolean disabled flag", { disabled: 1 }],
      ["a blank writer", { updatedBy: " " }],
      ["a date without a time", { updatedAt: "2026-11-23" }],
      ["a non-string source", { source: 1 }],
    ])("rejects %s", (_label, change) => {
      expect(FormulaDefinition.safeParse({ ...definition, ...change }).success).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("accepts source at the limit and rejects one unit more", () => {
      expect(FormulaDefinition.safeParse({ ...definition, source: "1".repeat(40_000) }).success).toBe(true);
      expect(FormulaDefinition.safeParse({ ...definition, source: "1".repeat(40_001) }).success).toBe(false);
    });

    it("counts source length in UTF-16 units", () => {
      expect(FormulaDefinition.safeParse({ ...definition, source: "😀".repeat(20_000) }).success).toBe(true);
      expect(FormulaDefinition.safeParse({ ...definition, source: `a${"😀".repeat(20_000)}` }).success).toBe(false);
    });

    it("checks shape only: invalid formula text is for validateStored", () => {
      expect(FormulaDefinition.safeParse({ ...definition, source: "1+" }).success).toBe(true);
    });

    it("drops unknown fields, so a client can't sync its own writer id", () => {
      expect(FormulaDefinition.parse({ ...definition, clientId: "c1" })).toEqual(definition);
    });
  });
});

describe("property name schemas", () => {
  describe("positive", () => {
    it("accepts a valid name in both schemas", () => {
      expect(PropertyName.parse("Unit price")).toBe("Unit price");
      expect(PropertyNameInput.parse("Unit price")).toBe("Unit price");
    });

    it("exports the id schema", () => {
      expect(PropertyId.parse(id)).toBe(id);
    });
  });

  describe("negative", () => {
    it.each([
      ["decomposed text", `Cafe${char(0x301)}`],
      ["only spaces", "  "],
      ["surrounding spaces", " a "],
      ["a zero-width space", `a${char(0x200b)}b`],
      ["a bidi override", `a${char(0x202e)}b`],
      ["a newline", "a\nb"],
      ["only a joiner", char(0x200d)],
      ["a braille blank", char(0x2800)],
    ])("rejects %s on write but still reads it", (_label, name) => {
      expect(PropertyNameInput.safeParse(name).success).toBe(false);
      expect(PropertyName.parse(name)).toBe(name);
      expect(Property.parse({ id, name, version: 0, type: "text" }).name).toBe(name);
    });

    it("rejects what can't be read at all in both schemas", () => {
      for (const name of ["", "a".repeat(257), `a${String.fromCharCode(0xd800)}`]) {
        expect(PropertyName.safeParse(name).success).toBe(false);
        expect(PropertyNameInput.safeParse(name).success).toBe(false);
      }
    });
  });

  describe("edge cases", () => {
    it("accepts 256 units and rejects 257 on write", () => {
      expect(PropertyNameInput.safeParse("a".repeat(256)).success).toBe(true);
      expect(PropertyNameInput.safeParse("a".repeat(257)).success).toBe(false);
    });

    it("counts a surrogate pair as two units in both schemas", () => {
      expect(PropertyName.safeParse("😀".repeat(128)).success).toBe(true);
      expect(PropertyName.safeParse(`a${"😀".repeat(128)}`).success).toBe(false);
      expect(PropertyNameInput.safeParse(`a${"😀".repeat(128)}`).success).toBe(false);
    });

    it("rejects rather than normalizes, returning the input unchanged when valid", () => {
      expect(PropertyNameInput.parse("Café")).toBe("Café");
      expect(PropertyNameInput.safeParse("Café".normalize("NFD")).success).toBe(false);
    });
  });
});
