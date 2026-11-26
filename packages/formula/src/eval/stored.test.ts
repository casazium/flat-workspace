import type { FormulaDefinition, Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { rng } from "../testing.ts";
import { cellKey, evaluate, type StoredValue } from "./evaluate.ts";
import { createFuelMeter } from "./fuel.ts";
import { chargeSize, prepareMeteredReader, prepareStoredReader } from "./stored.ts";
import { DATE_EMPTY, EMPTY, errorValue, type Value } from "./value.ts";
import { cellValue } from "./view.ts";

const base = { version: 0, deletedAt: null };
const id = (name: string) => `p_${name.padEnd(22, "x")}`;
const options = [
  { id: "o1", name: "Open" },
  { id: "o2", name: "Café" },
  { id: "o3", name: "Done" },
];
const PROPERTIES: Property[] = [
  { ...base, id: id("text"), name: "Text", type: "text" },
  { ...base, id: id("url"), name: "Url", type: "url" },
  { ...base, id: id("number"), name: "Number", type: "number", format: "plain" },
  { ...base, id: id("checkbox"), name: "Checkbox", type: "checkbox" },
  { ...base, id: id("date"), name: "Date", type: "date" },
  { ...base, id: id("select"), name: "Select", type: "select", options },
  { ...base, id: id("multi"), name: "Multi", type: "multiSelect", options },
  { ...base, id: id("person"), name: "Person", type: "person" },
];
const byType = (type: Property["type"]) => PROPERTIES.find((p) => p.type === type)!;
const read = (type: Property["type"], raw: StoredValue) => prepareStoredReader(byType(type))(raw);

/** Every stored property read by a one-reference formula, through `evaluate`. */
function evaluated(rows: Record<string, StoredValue>[]): Map<string, Value | string>[] {
  const formulas: Property[] = PROPERTIES.map((p) => ({ ...base, id: id(`f${p.type}`), name: `F ${p.type}`, type: "formula" }));
  const definitions = new Map<string, FormulaDefinition>(
    PROPERTIES.map((p, i) => [formulas[i]!.id, { propertyId: formulas[i]!.id, databaseId: "db", languageVersion: 1, source: `[#${p.id}]`, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-25T00:00:00Z" }]),
  );
  const rowIds = rows.map((_, i) => `r${i}`);
  const result = evaluate({
    schema: { databases: [{ id: "db", titlePropertyId: PROPERTIES[0]!.id, properties: [...PROPERTIES, ...formulas] }] },
    definitions,
    rows: { rowIds: () => rowIds, getValue: (rowId, propertyId) => rows[Number(rowId.slice(1))]![propertyId] ?? null, getEdges: () => [] },
    readSet: { hash: "stored" },
    principal: "member",
    clock: { nowUtcMs: 0 },
    zone: { name: "UTC", tzdataVersion: "test", initialOffsetSec: 0, transitions: [] },
    maxLanguageVersion: 1,
  });
  return rowIds.map((rowId) => {
    const values = new Map<string, Value | string>();
    PROPERTIES.forEach((p, i) => {
      const cell = cellValue(result.cells.get(cellKey(rowId, formulas[i]!.id))!);
      values.set(p.id, cell.kind === "value" ? cell.value : cell.kind);
    });
    return values;
  });
}

const TEXTS = ["", "a", "Café", "CAFÉ", "﻿a", "한국어", "각", "x".repeat(300), " spaced "];
const RAWS: StoredValue[] = [null, true, false, 0, -0, 1.5, -2e300, Number.NaN, Number.POSITIVE_INFINITY, ...TEXTS, "2026-11-25", "2026-02-30", "2026-11-25T10:00:00Z", "2026-11-25T10:00:00+05:30", [], ["o1"], ["o9", "o2", "o1"], ["Ann", "Bö"], [""], ["o1", "o1"]];

describe("positive", () => {
  it("reads each stored type as formulas see it", () => {
    expect(read("text", "Café")).toBe("Café");
    expect(read("url", "https://example.test/a")).toBe("https://example.test/a");
    expect(read("number", 1.5)).toBe(1.5);
    expect(read("checkbox", true)).toBe(true);
    expect(read("date", "2026-11-25")).toEqual({ t: "date", days: Date.UTC(2026, 10, 25) / 86_400_000 });
    expect(read("date", "2026-11-25T10:00:00Z")).toEqual({ t: "datetime", ms: Date.UTC(2026, 10, 25, 10) });
    expect(read("select", "o2")).toBe("Café");
    expect(read("multiSelect", ["o3", "o1"])).toEqual({ t: "list", items: ["Done", "Open"] });
    expect(read("person", ["Ann", "Bö"])).toEqual({ t: "list", items: ["Ann", "Bö"] });
  });

  it("agrees with what evaluate reads, for every stored type and a wide set of raw values", () => {
    const random = rng(10);
    const rows: Record<string, StoredValue>[] = Array.from({ length: 120 }, () => Object.fromEntries(PROPERTIES.map((p) => [p.id, RAWS[random(RAWS.length)] ?? null])));
    // Every raw value for every type, as well as random mixes.
    for (const raw of RAWS) rows.push(Object.fromEntries(PROPERTIES.map((p) => [p.id, raw])));
    const results = evaluated(rows);
    rows.forEach((row, i) => {
      for (const property of PROPERTIES) expect([property.type, row[property.id], results[i]!.get(property.id)]).toEqual([property.type, row[property.id], prepareStoredReader(property)(row[property.id]!)]);
    });
  });

  it("charges a metered read by size: text by length, arrays by item and by their text (the pinned workload hash guards the rest)", () => {
    const meter = createFuelMeter(Infinity);
    prepareMeteredReader(byType("text"))("abc", meter);
    expect(meter.units.textPer16CodePoints).toBe(1);
    prepareMeteredReader(byType("multiSelect"))(["o1", "o2"], meter);
    expect(meter.units.listItem).toBe(2);
    expect(meter.units.textPer16CodePoints).toBe(2);
  });
});

describe("negative", () => {
  it("refuses a property with no stored value", () => {
    expect(() => prepareStoredReader({ ...base, id: id("f"), name: "F", type: "formula" })).toThrow(RangeError);
    expect(() => prepareStoredReader({ ...base, id: id("r"), name: "R", type: "rollup", relationPropertyId: id("rel"), targetPropertyId: id("t"), aggregate: "count" })).toThrow(RangeError);
    expect(() => prepareStoredReader({ ...base, id: id("rel"), name: "Rel", type: "relation", targetDatabaseId: "db2" })).toThrow(/no stored value/);
  });

  it("reads a value of the wrong shape as #VALUE!, or as Empty where the type has no error", () => {
    expect(read("text", 5)).toEqual(errorValue("#VALUE!"));
    expect(read("number", "5")).toEqual(errorValue("#VALUE!"));
    expect(read("number", Number.NaN)).toEqual(errorValue("#VALUE!"));
    expect(read("date", "2026-02-30")).toEqual(errorValue("#VALUE!"));
    expect(read("date", 5)).toEqual(errorValue("#VALUE!"));
    expect(read("multiSelect", "o1")).toEqual(errorValue("#VALUE!"));
    expect(read("person", [5] as unknown as StoredValue)).toEqual(errorValue("#VALUE!"));
    expect(read("select", ["o1"])).toBe(EMPTY);
    expect(read("checkbox", "true")).toBe(false);
  });

  it("aborts a metered read whose charge crosses the meter's limit, before the work", () => {
    const meter = createFuelMeter(1);
    expect(() => prepareMeteredReader(byType("text"))("x".repeat(100), meter)).toThrow("cell fuel exhausted");
  });
});

describe("edge cases", () => {
  it("reads unset values as Empty, a date property's as date-tagged Empty, and a checkbox's as FALSE", () => {
    for (const type of ["text", "url", "number", "select", "multiSelect", "person"] as const) expect(read(type, null)).toBe(EMPTY);
    expect(read("text", "")).toBe(EMPTY);
    expect(read("date", null)).toBe(DATE_EMPTY);
    expect(read("checkbox", null)).toBe(false);
  });

  it("turns -0 into 0, drops stale and repeated option ids' absence, and keeps a byte-order mark", () => {
    expect(Object.is(read("number", -0), 0)).toBe(true);
    expect(read("select", "o9")).toBe(EMPTY);
    expect(read("multiSelect", ["o9"])).toBe(EMPTY);
    expect(read("multiSelect", ["o1", "o1"])).toEqual({ t: "list", items: ["Open", "Open"] });
    expect(read("text", "﻿a")).toBe("﻿a");
  });

  it("normalizes option names once, when prepared, so a later change to the property object doesn't reach the reader", () => {
    const property = { ...base, id: id("s2"), name: "S", type: "select", options: [{ id: "o1", name: "A" }] } as Property & { options: { id: string; name: string }[] };
    const reader = prepareStoredReader(property);
    property.options[0]!.name = "B";
    expect(reader("o1")).toBe("A");
    expect(prepareStoredReader(property)("o1")).toBe("B");
  });

  it("charges a long array in chunks as it is measured, the same total as one charge", () => {
    const meter = createFuelMeter(Infinity);
    chargeSize([{ t: "list", items: Array.from({ length: 2500 }, () => "ab") }], meter);
    expect(meter.units.listItem).toBe(2500);
  });
});
