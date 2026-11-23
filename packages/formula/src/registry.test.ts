import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import { parseFormula } from "./parser.ts";
import { checkArity, FUNCTIONS, LANGUAGE_VERSION, type Category } from "./registry.ts";
import type { Node } from "./tree.ts";

const treeOf = (source: string): Node | null => {
  const result = parseFormula(source);
  if (!result.ok) throw new Error(result.errors[0]!.code);
  return result.tree;
};
const codes = (source: string, version?: number) => checkArity(treeOf(source), version).map((e) => e.code);
const call = (name: string, count: number) => `${name}(${Array(count).fill("1").join(";")})`;

const EXPECTED: Record<Category, string> = {
  math: "ABS CEILING EXP FLOOR INT LN LOG LOG10 MOD PI POWER ROUND ROUNDDOWN ROUNDUP SIGN SQRT TRUNC",
  aggregate: "AVERAGE COUNT COUNTA COUNTBLANK MAX MEDIAN MIN PRODUCT SUM",
  text: "CONCATENATE EXACT FIND LEFT LEN LOWER MID PROPER REPLACE REPT RIGHT SEARCH SUBSTITUTE T TRIM UPPER VALUE",
  logic: "AND CHOOSE FALSE IF IFERROR IFNA NOT OR TRUE XOR",
  information: "ISBLANK ISERR ISERROR ISLOGICAL ISNA ISNONTEXT ISNUMBER ISTEXT NA",
  date: "DATE DATEVALUE DAY DAYS EDATE EOMONTH HOUR ISOWEEKNUM MINUTE MONTH NOW SECOND TODAY WEEKDAY YEAR",
  ours: "DB.DATEONLY DB.DATETIME DB.HAS",
};
const n = LIMITS.arguments;
const ARITIES: [number, number, string][] = [
  [0, 0, "FALSE NA NOW PI TODAY TRUE"],
  [1, 1, "ABS COUNTBLANK DATEVALUE DAY DB.DATEONLY EXP HOUR INT ISBLANK ISERR ISERROR ISLOGICAL ISNA ISNONTEXT ISNUMBER ISOWEEKNUM ISTEXT LEN LN LOG10 LOWER MINUTE MONTH NOT PROPER SECOND SIGN SQRT T TRIM UPPER VALUE YEAR"],
  [2, 2, "DAYS DB.HAS EDATE EOMONTH EXACT IFERROR IFNA MOD POWER REPT"],
  [3, 3, "DATE MID"],
  [4, 4, "REPLACE"],
  [1, 2, "LEFT LOG RIGHT ROUND ROUNDDOWN ROUNDUP TRUNC WEEKDAY"],
  [1, 3, "CEILING FLOOR IF"],
  [2, 3, "FIND SEARCH"],
  [3, 4, "SUBSTITUTE"],
  [3, 6, "DB.DATETIME"],
  [2, n, "CHOOSE"],
  [1, n, "AND AVERAGE CONCATENATE COUNT COUNTA MAX MEDIAN MIN OR PRODUCT SUM XOR"],
];
const arityCases = ARITIES.flatMap(([min, max, names]) => names.split(" ").map((name) => [name, min, max] as const));

describe("function registry", () => {
  describe("positive", () => {
    it.each(Object.entries(EXPECTED))("lists exactly the %s functions", (category, names) => {
      const found = [...FUNCTIONS.values()].filter((f) => f.category === category).map((f) => f.name).sort();
      expect(found).toEqual(names.split(" ").sort());
    });

    it.each(arityCases)("%s takes %i to %i arguments", (name, min, max) => {
      expect(FUNCTIONS.get(name)).toMatchObject({ min, max, since: 1 });
    });

    it.each(arityCases.filter(([name]) => name !== "TRUE" && name !== "FALSE"))("accepts %s at its minimum and maximum", (name, min, max) => {
      expect(codes(call(name, min))).toEqual([]);
      expect(codes(call(name, max))).toEqual([]);
    });

    it("accepts bare and called logicals, which parse to literals", () => {
      expect(codes("TRUE")).toEqual([]);
      expect(codes("FALSE()")).toEqual([]);
    });

    it("counts empty arguments", () => {
      expect(codes("IF(1;;2)")).toEqual([]);
      expect(codes("MOD(;)")).toEqual([]);
    });
  });

  describe("negative", () => {
    it.each(arityCases.filter(([name, min]) => min > 0 && name !== "TRUE" && name !== "FALSE"))("rejects %s below its minimum", (name, min) => {
      expect(codes(call(name, min - 1))).toEqual(["arity"]);
    });

    it.each(arityCases.filter(([, , max]) => max < n))("rejects %s above its maximum", (name, _min, max) => {
      expect(codes(call(name, max + 1))).toEqual(["arity"]);
    });

    it.each([["NOSUCH(1)"], ["INDIRECT(1)"], ["OFFSET(1;2;3)"], ["HYPERLINK(1)"], ["INFO(1)"], ["CELL(1)"], ["DDE(1)"], ["FORMULA(1)"], ["DB.NOPE(1)"], ["constructor(1)"], ["toString(1)"]])("rejects the unknown function %s", (source) => {
      expect(codes(source)).toEqual(["unknown-function"]);
    });

    it("reports the name and counts", () => {
      expect(checkArity(treeOf("MOD(1)"))[0]).toMatchObject({ code: "arity", span: { start: 0, end: 6 }, params: { name: "MOD", min: 2, max: 2, got: 1 } });
    });

    it("rejects a function newer than the language version", () => {
      expect(codes("SUM(1)", 0)).toEqual(["unknown-function"]);
    });
  });

  describe("edge cases", () => {
    it("has 80 functions, and the table is consistent", () => {
      expect(FUNCTIONS.size).toBe(80);
      expect(arityCases).toHaveLength(80);
      expect(LANGUAGE_VERSION).toBe(1);
      for (const f of FUNCTIONS.values()) expect(f.min, f.name).toBeLessThanOrEqual(f.max);
    });

    it("every name fits the grammar", () => {
      for (const name of FUNCTIONS.keys()) expect(parseFormula(`${name}()`).ok, name).toBe(true);
    });

    it("is case-insensitive through the parser", () => {
      expect(codes("sum(1)")).toEqual([]);
      expect(codes("db.has(1;2)")).toEqual([]);
    });

    it("finds problems in nested calls, in source order", () => {
      expect(checkArity(treeOf("SUM(MOD(1);NOPE(2);(ABS()))")).map((e) => e.params?.name)).toEqual(["MOD", "NOPE", "ABS"]);
    });

    it("handles no formula and a formula with no calls", () => {
      expect(checkArity(null)).toEqual([]);
      expect(codes("1+2")).toEqual([]);
    });

    it("caps diagnostics", () => {
      const many = Array(100).fill("NOPE()").join("+");
      expect(codes(many)).toHaveLength(LIMITS.diagnostics);
    });
  });
});
