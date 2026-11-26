import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as formula from "../index.ts";
import { parseFormula } from "../parser.ts";
import { references } from "../print.ts";
import { checkCorpus, encodeValue, sameExpected, type CorpusFile } from "../testing.ts";
import costTable from "./fuel-costs.v1.json" with { type: "json" };
import { createFuelMeter, FUEL_KINDS, FUEL_V1, textBlocks, textFuel, type FuelCosts, type FuelKind } from "./fuel.ts";
import { CellFuelExhausted, DATE_EMPTY, EMPTY, errorValue, isEmpty, isError, makeList, MAX_LIST_ITEMS, numberResult, REASON_CODES, type Scalar } from "./value.ts";

const load = <T,>(file: string) => JSON.parse(readFileSync(new URL(`../../fixtures/${file}`, import.meta.url), "utf8")) as T;
const file = load<CorpusFile>("corpus-expected.json");
const { expected, context } = file;
const one = (want: CorpusFile["expected"][string]): CorpusFile => ({ context, expected: { a: want } });
const pending = load<string[]>("corpus-pending.json");
const corpus = Object.values(load<Record<string, { source: string }[]>>("corpus.json")).flat();

describe("evaluator values, fuel and corpus harness", () => {
  describe("positive", () => {
    it("counts units by kind and charges each at its cost, including costs other than 1", () => {
      const costs = { ...FUEL_V1.costs, searchCodePoint: 7, listItem: 3, textPer16CodePoints: 5 } as FuelCosts;
      const meter = createFuelMeter(Infinity, costs);
      meter.charge("listItem", 4);
      meter.chargeSearch(29);
      meter.chargeText(17);
      meter.charge("node", 1);
      expect(meter.units).toMatchObject({ listItem: 4, searchCodePoint: 29, textPer16CodePoints: 2, node: 1, cell: 0 });
      expect(meter.total).toBe(4 * 3 + 29 * 7 + 2 * 5 + 1);
    });

    it("names exactly the cost table's kinds, so a misspelt kind can't charge undefined", () => {
      expect([...FUEL_KINDS].sort()).toEqual(Object.keys(costTable.costs).sort());
      expect(Object.keys(createFuelMeter().units).sort()).toEqual([...FUEL_KINDS].sort());
    });
    it("carries an error's code and reason", () => {
      expect(errorValue("#REF!", "cycle")).toStrictEqual({ t: "error", code: "#REF!", reason: "cycle" });
      expect(errorValue("#NUM!")).toStrictEqual({ t: "error", code: "#NUM!" });
    });

    it("classifies values", () => {
      expect(isError(errorValue("#N/A"))).toBe(true);
      expect(isEmpty(EMPTY)).toBe(true);
      expect(isEmpty(DATE_EMPTY)).toBe(true);
    });

    it("builds a list, keeping order, and an Error item", () => {
      const bad = errorValue("#N/A");
      expect(makeList(["b", 1, bad, true])).toEqual({ t: "list", items: ["b", 1, bad, true] });
    });

    it("passes ordinary numbers through", () => {
      expect(numberResult(1.5)).toBe(1.5);
    });

    it("pins every value in the version 1 fuel table", () => {
      expect(FUEL_V1).toStrictEqual({
        languageVersion: 1,
        cellFuel: 216_609,
        passFuel: 4_332_184,
        costs: { node: 1, propertyRead: 1, arithmetic: 1, nonIntegerAdd: 4, comparison: 1, wholePowerDigit: 1, transcendental: 8, textPer16CodePoints: 2, complexTextPer16: 5, searchCodePoint: 1, searchStep: 1, listItem: 1, sortStep: 1, dateField: 2, zoneLookup: 2, relationEdge: 1, rollupRow: 1, exponentStep: 3, cell: 3, edgeCheck: 1 },
      });
    });

    it("has one expected value for every corpus formula, and nothing is still pending", () => {
      expect(Object.keys(expected).sort()).toEqual(corpus.map((c) => c.source).sort());
      expect(pending).toEqual([]);
    });

    it("declares every property the corpus reads, with a row value decoded by its type", () => {
      const byName = new Map(context.properties.map((p) => [p.name, p]));
      const byId = new Map(context.properties.map((p) => [p.id, p]));
      for (const { source } of corpus) {
        const parsed = parseFormula(source);
        if (!parsed.ok) throw new Error(source);
        for (const ref of references(parsed.tree)) {
          const property = ref.by === "id" ? byId.get(ref.key) : byName.get(ref.key);
          expect(property, `${source}: ${ref.key}`).toBeDefined();
          expect(context.row, ref.key).toHaveProperty([property!.id]);
        }
      }
      expect(byName.get("Due")?.type).toBe("date");
      expect(byName.get("Tags")?.options?.map((o) => o.id)).toEqual(context.row[byName.get("Tags")!.id]);
      expect(byId.get("p_AAAAAAAAAAAAAAAAAAAAAA")?.name).toBe("Other");
    });

    it("passes the context to the evaluator", () => {
      let seen: unknown = null;
      checkCorpus(one({ number: 1 }), [], (_source, given) => {
        seen = given;
        return 1;
      });
      expect(seen).toBe(context);
    });

    it("encodes every scalar", () => {
      expect(encodeValue(1)).toEqual({ number: 1 });
      expect(encodeValue("a")).toEqual({ text: "a" });
      expect(encodeValue(false)).toEqual({ logical: false });
      expect(encodeValue({ t: "date", days: 0 })).toEqual({ date: "1970-01-01" });
      expect(encodeValue({ t: "datetime", ms: 1 })).toEqual({ datetime: "1970-01-01T00:00:00.001Z" });
      expect(encodeValue(EMPTY)).toStrictEqual({ empty: true });
      expect(encodeValue(DATE_EMPTY)).toStrictEqual({ empty: true, date: true });
      expect(encodeValue(errorValue("#N/A"))).toStrictEqual({ error: "#N/A" });
      expect(encodeValue(errorValue("#REF!", "cycle"))).toStrictEqual({ error: "#REF!", reason: "cycle" });
    });
  });

  describe("negative", () => {
    it("rejects an unknown kind, and costs that aren't positive whole numbers", () => {
      const meter = createFuelMeter(10);
      expect(() => meter.charge("nope" as FuelKind, 1)).toThrow(RangeError);
      expect(meter.total).toBe(0);
      for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) expect(() => createFuelMeter(10, { ...FUEL_V1.costs, cell: bad } as FuelCosts), String(bad)).toThrow(RangeError);
      expect(() => textBlocks(-1)).toThrow(RangeError);
    });
    it("turns overflow and NaN into #NUM!", () => {
      for (const x of [Infinity, -Infinity, Number.NaN]) expect(numberResult(x)).toEqual({ t: "error", code: "#NUM!" });
    });

    it("rejects a list over the cap rather than truncating", () => {
      expect(makeList(Array<Scalar>(MAX_LIST_ITEMS + 1).fill(1))).toEqual({ t: "error", code: "#VALUE!", reason: "list-limit" });
    });

    it("does not classify other values", () => {
      for (const value of [0, "", false, { t: "date", days: 0 } as const]) {
        expect(isError(value)).toBe(false);
        expect(isEmpty(value)).toBe(false);
      }
    });

    it("reports a stale pending entry, so the list can't hide a passing formula", () => {
      expect(checkCorpus(one({ number: 1 }), ["a"], () => 1)).toEqual(["stale pending entry: a"]);
    });

    it("reports a wrong result, a throwing evaluator and a missing evaluator", () => {
      expect(checkCorpus(one({ number: 1 }), [], () => 2)).toEqual(["wrong result: a"]);
      expect(checkCorpus(one({ number: 1 }), [], () => { throw new Error("no"); })).toEqual(["wrong result: a"]);
      expect(checkCorpus(one({ number: 1 }), [], null)).toEqual(["no evaluator for: a"]);
    });

    it("reports unknown and duplicate pending entries", () => {
      expect(checkCorpus({ context, expected: {} }, ["x"], null)).toEqual(["unknown pending entry: x"]);
      expect(checkCorpus(one({ number: 1 }), ["a", "a"], null)).toEqual(["duplicate pending entry"]);
    });

    it("refuses a text length that would disable the fuel limit", () => {
      for (const n of [Number.NaN, Infinity, -1, 1.5]) expect(() => textFuel(n)).toThrow(RangeError);
      for (const cost of [Number.NaN, Infinity, -1, 0, 1.5]) expect(() => textFuel(1, cost)).toThrow(RangeError);
    });

    it("a meter aborts past its limit and reports the total including that charge", () => {
      const meter = createFuelMeter(10);
      meter.chargeSearch(10);
      expect(meter.total).toBe(10);
      let caught: unknown = null;
      try {
        meter.chargeText(17);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CellFuelExhausted);
      // 10 search units, then 17 code points of text: two blocks at the text cost.
      expect((caught as CellFuelExhausted).total).toBe(10 + 2 * FUEL_V1.costs.textPer16CodePoints);
    });

    it("a meter refuses invalid units and limits", () => {
      const meter = createFuelMeter(10);
      for (const units of [Number.NaN, -1, 0.5, Infinity]) expect(() => meter.chargeSearch(units)).toThrow(RangeError);
      expect(meter.total).toBe(0);
      for (const limit of [Number.NaN, -1, 0.5]) expect(() => createFuelMeter(limit)).toThrow(RangeError);
    });

    it("a wrong tag, reason, sign or NaN does not match", () => {
      expect(checkCorpus(one({ empty: true }), [], () => DATE_EMPTY)).toEqual(["wrong result: a"]);
      expect(checkCorpus(one({ error: "#REF!" }), [], () => errorValue("#REF!", "cycle"))).toEqual(["wrong result: a"]);
      expect(checkCorpus(one({ number: 0 }), [], () => -0)).toEqual(["wrong result: a"]);
      expect(checkCorpus(one({ number: 0 }), [], () => Number.NaN)).toEqual(["wrong result: a"]);
      expect(sameExpected(null, { number: 1 })).toBe(false);
      expect(sameExpected({ text: "a" }, { number: 1 })).toBe(false);
    });

    it("does not expose the evaluator from the package entry point before the Unicode gate", () => {
      for (const name of ["evaluate", "canon", "snap", "add", "subtract", "makeList", "FUEL_V1", "nfc", "foldKey", "concatenate", "TEXT_FUNCTIONS", "MATH_FUNCTIONS"]) expect(Object.keys(formula)).not.toContain(name);
    });
  });

  describe("edge cases", () => {
    it("aborts on the charge that crosses the limit, counting it, and not on one that reaches it exactly", () => {
      const meter = createFuelMeter(12, { ...FUEL_V1.costs, listItem: 3 } as FuelCosts);
      meter.charge("listItem", 4);
      expect(meter.total).toBe(12);
      expect(() => meter.charge("listItem", 1)).toThrow(CellFuelExhausted);
      // The crossing charge is in the reported total but not in the paid units: its work never runs.
      expect(meter.units.listItem).toBe(4);
      expect(meter.total).toBe(15);
      expect(textBlocks(0)).toBe(1);
      expect([16, 17].map(textBlocks)).toEqual([1, 2]);
    });
    it("normalizes negative zero", () => {
      expect(Object.is(numberResult(-0), 0)).toBe(true);
    });

    it("an empty list, and a list of only empty items, is Empty", () => {
      expect(makeList([])).toBe(EMPTY);
      expect(makeList(["", EMPTY])).toBe(EMPTY);
      expect(makeList(["", EMPTY, DATE_EMPTY])).toBe(DATE_EMPTY);
    });

    it("accepts exactly the cap, and counts after dropping empty items", () => {
      expect(makeList(Array<Scalar>(MAX_LIST_ITEMS).fill(1))).toMatchObject({ t: "list" });
      expect(makeList([...Array<Scalar>(MAX_LIST_ITEMS).fill(1), ""])).toMatchObject({ t: "list" });
    });

    it("keeps zero and FALSE in a list, since they are not empty", () => {
      expect(makeList([0, false])).toEqual({ t: "list", items: [0, false] });
    });

    it("has fixed empties and all six reasons", () => {
      expect(Object.isFrozen(EMPTY) && Object.isFrozen(DATE_EMPTY)).toBe(true);
      expect(REASON_CODES).toEqual(["cycle", "depth", "deleted", "disabled", "fuel", "list-limit"]);
    });

    it("a default meter uses the cell budget, exactly at the limit", () => {
      const meter = createFuelMeter();
      meter.chargeSearch(FUEL_V1.cellFuel);
      expect(meter.total).toBe(FUEL_V1.cellFuel);
      expect(() => meter.chargeSearch(1)).toThrow(CellFuelExhausted);
    });

    it("charges text per started block of 16", () => {
      expect([0, 1, 16, 17, 32, 33].map((n) => textFuel(n))).toEqual([1, 1, 1, 2, 2, 3].map((blocks) => blocks * FUEL_V1.costs.textPer16CodePoints));
      expect(textFuel(17, 3)).toBe(6);
    });

    it("has no list encoding in the scalar corpus notation", () => {
      expect(encodeValue({ t: "list", items: [1] })).toBeNull();
    });

    it("an empty corpus has no problems", () => {
      expect(checkCorpus({ context, expected: {} }, [], null)).toEqual([]);
      expect(checkCorpus({ context, expected: {} }, [], () => 1)).toEqual([]);
    });
  });
});
