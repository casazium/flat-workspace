import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { toDisplay, toStored, validateStored, type PropertyContext } from "./forms.ts";
import { parseFormula } from "./parser.ts";
import { print } from "./print.ts";
import { sexpr } from "./testing.ts";

type Case = { source: string; tree: string };
type Negative = { source: string; code: string; start: number; end: number };

const load = <T,>(file: string) => JSON.parse(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), "utf8")) as T;
const corpus = load<Record<string, Case[]>>("corpus.json");
const negative = load<Negative[]>("negative.json");
const all = Object.values(corpus).flat();

const id = (c: string) => `p_${c.repeat(22)}`;
const NAMES = ["Price", "Quantity", "Unit price", "Q1", "Q2", "Q3", "Done", "Due", "Total", "#Ref", "Cost]s", "Größe", "Tags"];
const properties: PropertyContext = [
  ...NAMES.map((name, i) => ({ id: `p_${String(i).padStart(22, "0")}`, name, state: "live" as const })),
  { id: id("A"), name: "Other", state: "live" },
];

describe("formula corpus", () => {
  describe("positive", () => {
    it.each(all.map((c) => [c.source, c.tree]))("parses %s to its hand-written tree", (source, expected) => {
      const result = parseFormula(source);
      if (!result.ok) throw new Error(result.errors[0]!.code);
      expect(sexpr(result.tree)).toBe(expected);
    });

    it.each(all.map((c) => [c.source]))("saves %s as a valid stored formula that displays and saves back unchanged", (source) => {
      const saved = toStored([{ t: "text", text: source }], properties, "");
      if (!saved.ok) throw new Error(saved.errors[0]!.code);
      expect(validateStored({ languageVersion: 1, source: saved.source }, properties, "")).toEqual({ ok: true });
      const again = toStored(toDisplay(saved.source, properties), properties, saved.source);
      expect(again).toMatchObject({ ok: true, source: saved.source });
    });

    it.each(all.map((c) => [c.source]))("prints %s and reads back the same tree", (source) => {
      const result = parseFormula(source);
      if (!result.ok) throw new Error(result.errors[0]!.code);
      const again = parseFormula(print(result.tree));
      expect(again.ok && sexpr(again.tree)).toBe(sexpr(result.tree));
    });
  });

  describe("negative", () => {
    it.each(negative.map((c) => [c.source, c.code, c.start, c.end] as const))("rejects %j as %s at %i to %i", (source, code, start, end) => {
      const result = parseFormula(source);
      if (result.ok) throw new Error("expected a failure");
      expect(result.errors[0]).toMatchObject({ code, span: { start, end } });
    });
  });

  describe("edge cases", () => {
    it("has exactly 12 formulas in each of the five categories", () => {
      expect(Object.keys(corpus).sort()).toEqual(["dates", "logic", "math", "references", "text"]);
      for (const cases of Object.values(corpus)) expect(cases).toHaveLength(12);
      expect(all).toHaveLength(60);
    });

    it("has no duplicate sources", () => {
      expect(new Set(all.map((c) => c.source)).size).toBe(60);
      expect(new Set(negative.map((c) => c.source)).size).toBe(negative.length);
    });

    it("has at least 20 rejected formulas", () => {
      expect(negative.length).toBeGreaterThanOrEqual(20);
    });

    it("a wrong expected tree would fail", () => {
      const result = parseFormula("1+2*3");
      expect(result.ok && sexpr(result.tree)).not.toBe("(* (+ 1 2) 3)");
    });
  });
});
