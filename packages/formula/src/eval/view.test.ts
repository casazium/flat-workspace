import type { Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { rng } from "../testing.ts";
import { prepareFindFolded, findFolded } from "./functions-text.ts";
import { filterMatches, prepareFilter, type FilterCell, type FilterOperator, type FilterPropertyType } from "./filter.ts";
import { DATE_EMPTY, EMPTY, errorValue, type Cell, type Value } from "./value.ts";
import { cellValue, displayValue, filterCellOf } from "./view.ts";
import { createZoneContext } from "./zone.ts";

const base = { version: 0, deletedAt: null };
const pid = (name: string) => `p_${name.padEnd(22, "x")}`;
const options = [
  { id: "o1", name: "Open" },
  { id: "o2", name: "Done" },
];

function propertyOf(type: FilterPropertyType): Property {
  const common = { ...base, id: pid(type), name: type };
  switch (type) {
    case "select":
    case "multiSelect":
      return { ...common, type, options };
    case "number":
      return { ...common, type, format: "plain" };
    case "relation":
      return { ...common, type, targetDatabaseId: "db2" };
    case "rollup":
      return { ...common, type, relationPropertyId: pid("relation"), targetPropertyId: pid("t"), aggregate: "showAll" };
    default:
      return { ...common, type } as Property;
  }
}

const TYPES: FilterPropertyType[] = ["text", "url", "number", "checkbox", "select", "multiSelect", "person", "relation", "date", "formula", "rollup"];
const OPERATORS: FilterOperator[] = ["equals", "notEquals", "greaterThan", "lessThan", "before", "after", "contains", "isEmpty", "isNotEmpty"];

// A zone 5:30 ahead with a transition, so a Date and a DateTime can tie at a promoted midnight and a day boundary moves.
const zone = createZoneContext({ name: "Test/Zone", tzdataVersion: "test", initialOffsetSec: 19_800, transitions: [{ atUtcMs: Date.UTC(2026, 5, 1), offsetSec: -3_600 }] }, 0);
const DAY = Date.UTC(2026, 10, 25) / 86_400_000;
const midnight = zone.promote(DAY);

/** Text that folds, composes and decomposes: combining marks, Hangul syllables and jamo, case folding. */
const TEXTS = ["café", "Café", "CAFÉ", "caf", "é", "é", "한국어", "한", "국", "STRASSE", "straße", "ß", "ǅ", "ǆ", "ậ", "ậ", "x", "X", " x ", "o1", "o2", "o9", ""];
const RAWS: unknown[] = [
  ...TEXTS,
  0,
  -0,
  1,
  1.5,
  -2,
  1e300,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  true,
  false,
  "2026-11-25",
  "2026-11-26",
  "2026-02-30",
  new Date(midnight).toISOString(),
  "2026-11-25T00:00:00+05:30",
  "2026-11-25t00:00:00z",
  "2026-11-25T23:59:60Z",
  "5",
  null,
  undefined,
  {},
  ["o1"],
];
const SCALARS: Value[] = [
  ...TEXTS,
  0,
  1,
  1.5,
  -2,
  1e300,
  true,
  false,
  { t: "date", days: DAY },
  { t: "date", days: DAY + 1 },
  { t: "datetime", ms: midnight },
  { t: "datetime", ms: midnight - 1 },
  { t: "datetime", ms: midnight + 86_400_000 },
  EMPTY,
  DATE_EMPTY,
  errorValue("#VALUE!"),
  errorValue("#REF!", "cycle"),
];
const LISTS: Value[] = [
  { t: "list", items: ["Café", "x"] },
  { t: "list", items: ["CAFÉ"] },
  { t: "list", items: [1, true, "o1"] },
  { t: "list", items: [{ t: "date", days: DAY }, "x"] },
  { t: "list", items: ["x", errorValue("#N/A")] },
  { t: "list", items: [EMPTY, "x"] },
  { t: "list", items: ["", 0] },
];
const CELLS: FilterCell[] = [
  ...[...SCALARS, ...LISTS].map((value): FilterCell => ({ kind: "value", value })),
  { kind: "option", id: "o1", live: true },
  { kind: "option", id: "o9", live: false },
  { kind: "option", id: null, live: false },
  { kind: "items", ids: [] },
  { kind: "items", ids: ["o1"] },
  { kind: "items", ids: ["o2", "o1"] },
  { kind: "items", ids: ["café"] },
];

describe("positive", () => {
  it("agrees with the reference filter for every operator, property type, filter value and cell", () => {
    let checked = 0;
    let matched = 0;
    for (const type of TYPES) {
      const property = propertyOf(type);
      for (const operator of OPERATORS) {
        for (const value of RAWS) {
          // Prepared once and applied to every cell in turn, so state left by one row would show up in the next.
          const prepared = prepareFilter({ propertyId: property.id, operator, value }, property, zone);
          for (const cell of CELLS) {
            const want = filterMatches(type, operator, value, cell, zone);
            expect([type, operator, value, cell, prepared(cell)]).toEqual([type, operator, value, cell, want]);
            checked++;
            if (want.match) matched++;
          }
        }
      }
    }
    // The cross product exercises both outcomes heavily, so agreement isn't agreement on "no match".
    expect(checked).toBe(TYPES.length * OPERATORS.length * RAWS.length * CELLS.length);
    expect(matched).toBeGreaterThan(checked / 10);
  });

  it("agrees on seeded random text, where a needle and its row differ by case, composition or marks", () => {
    const random = rng(7);
    const pieces = ["a", "A", "é", "é", "̣", "̂", "한", "하", "ᆫ", "ß", "ss", "SS", " ", "Ǆ", "x"];
    const text = (n: number) => Array.from({ length: random(n) }, () => pieces[random(pieces.length)]!).join("");
    for (let i = 0; i < 300; i++) {
      const needle = text(4);
      const property = propertyOf(i % 2 === 0 ? "text" : "formula");
      for (const operator of ["contains", "equals", "notEquals"] as const) {
        const prepared = prepareFilter({ propertyId: property.id, operator, value: needle }, property, zone);
        for (let j = 0; j < 10; j++) {
          const cell: FilterCell = { kind: "value", value: text(12) };
          expect([needle, cell, prepared(cell)]).toEqual([needle, cell, filterMatches(property.type, operator, needle, cell, zone)]);
        }
      }
    }
  });

  it("finds a prepared needle where SEARCH would, from 1", () => {
    const find = prepareFindFolded("CAFÉ");
    expect(find("le café")).toBe(4);
    expect(find("nothing")).toBe(0);
    expect(find("Café café")).toBe(findFolded("CAFÉ", "Café café"));
  });

  it("shows a cell as a value, an Error cell as its Error, and a state as a whole", () => {
    expect(cellValue({ kind: "value", value: 3, fuel: 4 })).toEqual({ kind: "value", value: 3 });
    expect(cellValue({ kind: "error", error: "#REF!", reason: "cycle", fuel: 0 })).toEqual({ kind: "value", value: errorValue("#REF!", "cycle") });
    for (const kind of ["calculating", "updateRequired", "notAvailable"] as const) expect(cellValue({ kind } as Cell)).toEqual({ kind });
  });

  it("displays values as `&` would, DateTimes in the zone and Errors by code", () => {
    expect(displayValue(1.5, zone)).toBe("1.5");
    expect(displayValue(true, zone)).toBe("TRUE");
    expect(displayValue({ t: "date", days: DAY }, zone)).toBe("2026-11-25");
    expect(displayValue({ t: "datetime", ms: midnight }, zone)).toBe("2026-11-25T00:00:00.000-01:00");
    expect(displayValue({ t: "datetime", ms: Date.UTC(2026, 0, 1, 0, 0) }, zone)).toContain("2026-01-01");
    expect(displayValue({ t: "list", items: ["a", 2] }, zone)).toBe("a, 2");
    expect(displayValue(errorValue("#DIV/0!"), zone)).toBe("#DIV/0!");
  });

  it("builds the cell filters see from a stored value", () => {
    expect(filterCellOf(propertyOf("select"), "o1")).toEqual({ kind: "option", id: "o1", live: true });
    expect(filterCellOf(propertyOf("multiSelect"), ["o2", "o9", "o1"])).toEqual({ kind: "items", ids: ["o2", "o1"] });
    expect(filterCellOf(propertyOf("person"), ["u1", "u2"])).toEqual({ kind: "items", ids: ["u1", "u2"] });
    expect(filterCellOf(propertyOf("relation"), ["row9"])).toEqual({ kind: "items", ids: ["row9"] });
    expect(filterCellOf(propertyOf("text"), "Café")).toEqual({ kind: "value", value: "Café" });
    expect(filterCellOf(propertyOf("date"), "2026-11-25")).toEqual({ kind: "value", value: { t: "date", days: DAY } });
  });

  it("filters stored rows end to end: a select by id, a multi-select by item, text by folded substring", () => {
    const text = propertyOf("text");
    const contains = prepareFilter({ propertyId: text.id, operator: "contains", value: "CAFÉ" }, text, zone);
    expect(["Le café", "Tea", null].map((raw) => contains(filterCellOf(text, raw)).match)).toEqual([true, false, false]);
    const select = propertyOf("select");
    const isOpen = prepareFilter({ propertyId: select.id, operator: "equals", value: "o1" }, select, zone);
    expect(["o1", "o2", "o9", null].map((raw) => isOpen(filterCellOf(select, raw)).match)).toEqual([true, false, false, false]);
    const multi = propertyOf("multiSelect");
    const lacks = prepareFilter({ propertyId: multi.id, operator: "notEquals", value: "o1" }, multi, zone);
    expect([["o1"], ["o2"], [], ["o9", "o1"]].map((raw) => lacks(filterCellOf(multi, raw)).match)).toEqual([false, true, true, false]);
  });
});

describe("negative", () => {
  it("refuses a filter for another property, or an unknown operator", () => {
    const text = propertyOf("text");
    expect(() => prepareFilter({ propertyId: pid("other"), operator: "equals", value: "a" }, text, zone)).toThrow(/another property/);
    expect(() => prepareFilter({ propertyId: text.id, operator: "startsWith" as FilterOperator, value: "a" }, text, zone)).toThrow(/unknown filter operator/);
  });

  it("matches nothing and warns, on every row, when the value doesn't decode", () => {
    const number = propertyOf("number");
    const prepared = prepareFilter({ propertyId: number.id, operator: "equals", value: "5" }, number, zone);
    for (const cell of CELLS) expect(prepared(cell)).toEqual({ match: false, warning: "undecodable" });
  });

  it("refuses a stored cell for a formula or rollup, and reads a malformed multi-value as an Error", () => {
    expect(() => filterCellOf(propertyOf("formula"), null)).toThrow(/cellValue/);
    expect(() => filterCellOf(propertyOf("rollup"), null)).toThrow(RangeError);
    expect(filterCellOf(propertyOf("multiSelect"), "o1")).toEqual({ kind: "value", value: errorValue("#VALUE!") });
    // Entries that aren't option ids are skipped, as formulas skip them, rather than making the row an Error.
    expect(filterCellOf(propertyOf("multiSelect"), [3, "o1", null] as unknown as string[])).toEqual({ kind: "items", ids: ["o1"] });
    expect(filterCellOf(propertyOf("person"), [3] as unknown as string[])).toEqual({ kind: "value", value: errorValue("#VALUE!") });
    expect(filterCellOf(propertyOf("number"), "5")).toEqual({ kind: "value", value: errorValue("#VALUE!") });
  });

  it("lets an Error cell match only isNotEmpty", () => {
    const formula = propertyOf("formula");
    const cell: FilterCell = { kind: "value", value: errorValue("#N/A") };
    const results = OPERATORS.map((operator) => prepareFilter({ propertyId: formula.id, operator, value: "#N/A" }, formula, zone)(cell).match);
    expect(OPERATORS.filter((_, i) => results[i])).toEqual(["isNotEmpty"]);
  });
});

describe("edge cases", () => {
  it("matches nothing for an empty contains value, and the whole of any text for an empty prepared needle", () => {
    const text = propertyOf("text");
    expect(prepareFilter({ propertyId: text.id, operator: "contains", value: "" }, text, zone)({ kind: "value", value: "abc" }).match).toBe(false);
    expect(prepareFindFolded("")("abc")).toBe(1);
    expect(prepareFindFolded("")("")).toBe(1);
  });

  it("reuses one prepared needle across rows without carrying a partial match from one row to the next", () => {
    const find = prepareFindFolded("ab");
    expect(find("xa")).toBe(0);
    expect(find("bx")).toBe(0);
    expect(find("ab")).toBe(1);
    expect(find("a")).toBe(0);
  });

  it("treats a Date and a DateTime at the same promoted instant as a date property does: equal by day, not before or after", () => {
    const date = propertyOf("date");
    const cell: FilterCell = { kind: "value", value: { t: "datetime", ms: midnight } };
    const on = (operator: FilterOperator, value: string) => prepareFilter({ propertyId: date.id, operator, value }, date, zone)(cell).match;
    expect([on("equals", "2026-11-25"), on("before", "2026-11-25"), on("after", "2026-11-25")]).toEqual([true, false, false]);
    expect(on("equals", new Date(midnight).toISOString())).toBe(true);
  });

  it("reads a multi-select with every id stale as no items, and a select with an unset id as blank", () => {
    expect(filterCellOf(propertyOf("multiSelect"), ["o9"])).toEqual({ kind: "items", ids: [] });
    expect(filterCellOf(propertyOf("multiSelect"), null)).toEqual({ kind: "items", ids: [] });
    expect(filterCellOf(propertyOf("select"), null)).toEqual({ kind: "option", id: null, live: false });
    expect(filterCellOf(propertyOf("person"), null)).toEqual({ kind: "items", ids: [] });
  });

  it("prepares a property's filter cells once per property object: a later options change isn't seen", () => {
    const select = { ...propertyOf("select") } as Property & { options: { id: string; name: string }[] };
    select.options = [{ id: "o1", name: "Open" }];
    expect(filterCellOf(select, "o2").kind === "option" && (filterCellOf(select, "o2") as { live: boolean }).live).toBe(false);
    select.options.push({ id: "o2", name: "Done" });
    expect((filterCellOf(select, "o2") as { live: boolean }).live).toBe(false);
    // A new property object, as a schema update produces, is prepared afresh.
    expect((filterCellOf({ ...select, options: [...select.options] } as Property, "o2") as { live: boolean }).live).toBe(true);
  });

  it("displays Empty and Text `\"\"` as nothing, and a DateTime that can't be formatted as #NUM!", () => {
    expect(displayValue(EMPTY, zone)).toBe("");
    expect(displayValue(DATE_EMPTY, zone)).toBe("");
    expect(displayValue("", zone)).toBe("");
    expect(displayValue({ t: "datetime", ms: 253402300799999 }, createZoneContext({ name: "Far", tzdataVersion: "t", initialOffsetSec: 3600, transitions: [] }, 0))).toBe("#NUM!");
  });
});
