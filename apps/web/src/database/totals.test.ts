import { type Cell, type Value } from "@workspace/formula";
import type { Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { newProperty, type DatabaseRow } from "../rows/databases.ts";
import type { Computed } from "./computed.ts";
import { PROPS } from "./testing.tsx";
import { figureOf, givesNumbers, NO_FIGURE, rowCount, totalOf, TOTALS, totalsFor, type TotalKind } from "./totals.ts";
import { numbers } from "./cells.ts";

/** What a column adds up to, for each kind of column and each total it can have (decision 0172). */
const id = (name: string) => `p_${name.padEnd(22, "0")}`;
const FORMULA = { id: id("formula"), name: "Worked out", type: "formula", version: 0, deletedAt: null } as Property;
const RELATION = { id: id("rel"), name: "Tasks", type: "relation", targetDatabaseId: "d_2", version: 0, deletedAt: null } as Property;
const row = (i: number, cells: Record<string, unknown>): DatabaseRow => ({ id: `r_${i}`, title: `Row ${i}`, icon: null, sortKey: `a${i}`, cells, unconverted: {} }) as DatabaseRow;
const over = (property: Property, values: readonly unknown[]) => (kind: TotalKind) => figureOf(kind, property, values.map((v, i) => row(i, v === undefined ? {} : { [property.id]: v })), null);
/** A formula whose cells are these. */
const worked = (cells: ReadonlyArray<Cell | undefined>) => {
  const computed = { cell: (rowId: string) => cells[Number(rowId.slice(2))] } as unknown as Computed;
  return (kind: TotalKind) => figureOf(kind, FORMULA, cells.map((_, i) => row(i, {})), computed);
};
const value = (v: Value): Cell => ({ kind: "value", value: v, fuel: 0 });
const all = (figure: (kind: TotalKind) => string, property: Property) => Object.fromEntries(totalsFor(property).map((k) => [k, figure(k)]));

describe("positive", () => {
  it("gives a number column's figures as its cells are written, leaving blanks out", () => {
    const figures = all(over(PROPS.number, [52_000, 61_000, undefined, 45_000, null]), PROPS.number);
    expect(figures).toEqual({ sum: numbers.cell(158_000), average: numbers.average("52666.666666"), lowest: numbers.cell(45_000), highest: numbers.cell(61_000), filled: "3", empty: "2" });
    const percent = { ...PROPS.number, format: "percent" } as Property;
    expect(over(percent, [0.1, 0.2])("sum")).toBe(numbers.cell(0.3, "percent"));
    const money = { ...PROPS.number, format: "currency" } as Property;
    // Added whole, then shown with two decimals.
    expect(over(money, [0.004, 0.004, 0.004])("sum")).toBe(numbers.cell(0.01, "currency"));
  });

  it("rounds an average as chat does, from an exact division", () => {
    expect(over(PROPS.number, [7.35, 0, 0, 0, 0, 0])("average")).toBe(numbers.average("1.225"));
    expect(numbers.average("1.225")).not.toBe(numbers.average(7.35 / 6));
  });

  it("gives the first and last date, how many boxes are ticked, and what is filled in elsewhere", () => {
    expect(all(over(PROPS.date, ["2026-03-01", "2025-12-31", "2026-02-01T10:00:00Z", undefined]), PROPS.date)).toEqual({ earliest: expect.stringMatching(/2025/), latest: expect.stringMatching(/2026/), filled: "3", empty: "1" });
    expect(all(over(PROPS.checkbox, [true, false, undefined, true]), PROPS.checkbox)).toEqual({ checked: "2", unchecked: "2" });
    expect(all(over(PROPS.text, ["x", "", undefined]), PROPS.text)).toEqual({ filled: "1", empty: "2" });
    expect(all(over(PROPS.select, ["o_todo", undefined]), PROPS.select)).toEqual({ filled: "1", empty: "1" });
    expect(all(over(PROPS.person, ["u_ada", undefined]), PROPS.person)).toEqual({ filled: "1", empty: "1" });
    const links = { links: (rowId: string) => (rowId === "r_1" ? [{ edgeId: "e", id: "x", title: "X" }] : []) } as unknown as Computed;
    expect((["filled", "empty"] as const).map((k) => figureOf(k, RELATION, [row(0, {}), row(1, {}), row(2, {})], links))).toEqual(["1", "2"]);
  });

  it("adds up a formula's numbers, and gives the ends of its numbers or of its dates", () => {
    const figures = all(worked([value(1.5), value({ t: "empty", date: false }), value(2.5)]), FORMULA);
    expect(figures).toEqual({ sum: "4", average: "2", lowest: numbers.cell(1.5), highest: numbers.cell(2.5), filled: "2", empty: "1" });
    const dates = worked([value({ t: "date", days: 1 }), value({ t: "date", days: 0 })]);
    expect([dates("lowest"), dates("highest")]).toEqual(["1970-01-01", "1970-01-02"]);
  });

  it("counts the rows, and how many of them a filter leaves", () => {
    expect([rowCount(99, 99, false), rowCount(40, 99, true), rowCount(1, 1, false), rowCount(1, 1, true)]).toEqual(["99 rows", "40 of 99 rows", "1 row", "1 of 1 row"]);
    expect(rowCount(1, 12_000, true)).toBe(`1 of ${numbers.cell(12_000)} rows`);
  });
});

describe("negative", () => {
  it("counts a value that doesn't fit the column as empty, and doesn't add it", () => {
    const figures = all(over(PROPS.number, ["12", true, 5]), PROPS.number);
    expect(figures).toMatchObject({ sum: "5", average: "5", filled: "1", empty: "2" });
    expect(all(over(PROPS.date, [5, "soon"]), PROPS.date)).toEqual({ earliest: NO_FIGURE, latest: NO_FIGURE, filled: "0", empty: "2" });
    expect(over(PROPS.checkbox, ["yes"])("unchecked")).toBe("1");
    expect(over(PROPS.select, ["o_gone"])("filled")).toBe("0");
    expect(over(PROPS.person, [5])("filled")).toBe("0");
  });

  it("puts what a cell isn't ready for in place of the figure, the strongest first, whatever the total", () => {
    const [calculating, update, away]: Cell[] = [{ kind: "calculating" }, { kind: "updateRequired" }, { kind: "notAvailable" }];
    const error: Cell = { kind: "error", error: "#DIV/0!", fuel: 0 };
    for (const kind of totalsFor(FORMULA)) {
      expect(worked([value(1), calculating!, error])(kind)).toBe("Calculating…");
      expect(worked([calculating!, update!])(kind)).toBe("Needs a newer app");
      expect(worked([update!, calculating!, away!])(kind)).toBe("Not available");
      // Nothing was worked out at all.
      expect(worked([value(1), undefined])(kind)).toBe(NO_FIGURE);
      expect(figureOf(kind, FORMULA, [row(0, {})], null)).toBe(NO_FIGURE);
    }
    expect(figureOf("filled", RELATION, [row(0, {})], null)).toBe(NO_FIGURE);
  });

  it("says how many are in error rather than leaving them out, but counts them as filled in", () => {
    const error: Cell = { kind: "error", error: "#DIV/0!", fuel: 0 };
    for (const kind of ["sum", "average", "lowest", "highest"] as const) expect([worked([value(1), error])(kind), worked([error, error])(kind)]).toEqual(["1 error", "2 errors"]);
    expect([worked([value(1), error, value("")])("filled"), worked([value(1), error, value("")])("empty")]).toEqual(["2", "1"]);
  });

  it("gives no total for a kind it doesn't know or one that doesn't fit the column now", () => {
    expect(totalOf({ [PROPS.number.id]: "median" }, PROPS.number)).toBeNull();
    expect(totalOf({ [PROPS.text.id]: "sum" }, PROPS.text)).toBeNull();
    expect(totalOf({ title: "filled" }, "title")).toBeNull();
    expect(totalOf({}, { ...PROPS.text, id: "constructor" } as Property)).toBeNull();
    expect(totalOf({ [PROPS.number.id]: "sum", title: "rows" }, PROPS.number)).toBe("sum");
    expect(totalOf({ title: "rows" }, "title")).toBe("rows");
  });
});

describe("edge cases", () => {
  it("counts a person it doesn't know, who has left or is another guest, as filled in", () => {
    expect(all(over(PROPS.person, ["u_ada", "u_gone", "", null]), PROPS.person)).toEqual({ filled: "2", empty: "2" });
  });

  it("has a sum of nothing, and nothing else of it", () => {
    for (const values of [[], [undefined, null]]) {
      const n = String(values.length);
      expect(all(over(PROPS.number, values), PROPS.number)).toEqual({ sum: "0", average: NO_FIGURE, lowest: NO_FIGURE, highest: NO_FIGURE, filled: "0", empty: n });
    }
    expect(worked([])("sum")).toBe("0");
    expect(worked([value({ t: "empty", date: true })])("latest" as TotalKind)).toBe(NO_FIGURE);
  });

  it("passes over a stored day that isn't one, which still counts as filled in", () => {
    const figures = all(over(PROPS.date, ["2026-02-31", "2026-02-10", "2026-02-12"]), PROPS.date);
    expect(figures).toMatchObject({ filled: "3", empty: "0" });
    expect([figures["earliest"], figures["latest"]]).toEqual([over(PROPS.date, ["2026-02-10"])("latest"), over(PROPS.date, ["2026-02-12"])("latest")]);
  });

  it("doesn't add lists, text or yes and no, nor give an end of numbers and dates together", () => {
    const mixed = worked([value(2), value("7"), value(true), value({ t: "list", items: [100] })]);
    expect([mixed("sum"), mixed("average"), mixed("highest"), mixed("filled")]).toEqual(["2", "2", "2", "4"]);
    const both = worked([value(2), value({ t: "date", days: 1 })]);
    expect([both("lowest"), both("highest"), both("sum")]).toEqual([NO_FIGURE, NO_FIGURE, "2"]);
  });

  it("is written whole when it is more than a number holds, and the same in any order", () => {
    const most = Number.MAX_SAFE_INTEGER;
    expect(over(PROPS.number, [most, most, 1])("sum").replace(/\D/g, "")).toBe("18014398509481983");
    const thirds = Array.from({ length: 3_000 }, (_, i) => i / 3 + 0.1);
    for (const kind of ["sum", "average", "lowest", "highest"] as const) expect(over(PROPS.number, thirds)(kind)).toBe(over(PROPS.number, [...thirds].reverse())(kind));
  });

  it("offers every kind of column at least one total, each once and by a name of its own", () => {
    const types = [...Object.values(PROPS), FORMULA, RELATION, newProperty(id("x"), "X", "text")];
    for (const p of types) expect(new Set(totalsFor(p)).size).toBe(totalsFor(p).length);
    expect(new Set(types.flatMap((p) => totalsFor(p)).concat(totalsFor("title")))).toEqual(new Set(Object.keys(TOTALS)));
    expect(new Set(Object.values(TOTALS)).size).toBe(Object.keys(TOTALS).length);
  });
});

/** Columns whose values line up on the right (decision 0173). */
describe("positive: columns of numbers", () => {
  const of = (cells: ReadonlyArray<Cell | undefined>, property = FORMULA) => givesNumbers(property, cells.map((_, i) => row(i, {})), { cell: (rowId: string) => cells[Number(rowId.slice(2))] } as unknown as Computed);
  it("are number columns, with or without rows, and formulas and rollups that give numbers", () => {
    expect(givesNumbers(PROPS.number, [], null)).toBe(true);
    expect(of([value(5)])).toBe(true);
    expect(of([value(0)], { ...FORMULA, type: "rollup" } as Property)).toBe(true);
  });
  it("negative: aren't any other kind, nor formulas that give words, boxes or dates", () => {
    for (const p of [PROPS.text, PROPS.date, PROPS.checkbox, PROPS.select, PROPS.person, RELATION]) expect([p.type, givesNumbers(p, [row(0, { [p.id]: 5 })], null)]).toEqual([p.type, false]);
    for (const v of ["5", true] as Value[]) expect(of([value(v)])).toBe(false);
  });
  it("edge cases: are told by the first result with a value, past blanks, errors and those still being worked out", () => {
    expect(of([undefined, value(""), value({ t: "empty" } as Value), { kind: "error" } as unknown as Cell, value(1), value("x")])).toBe(true);
    expect(of([value("x"), value(1)])).toBe(false);
    expect([of([]), of([undefined]), givesNumbers(FORMULA, [row(0, {})], null)]).toEqual([false, false, false]);
  });
});
