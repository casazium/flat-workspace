import { describe, expect, it } from "vitest";
import { MAX_COLUMN_TOTALS, MAX_COLUMN_WIDTHS, MAX_STORED_WIDTH, View } from "./index.ts";
import { isViewPart, keepColumns, mapColumns, namedColumns, VIEW_FIELDS, viewParts, withViewParts } from "./view-parts.ts";

/** What of a view a change touched, and only that applied to another copy of it (decision 0161). */
const [A, B, C] = ["p_a", "p_b", "p_c"].map((p) => p.padEnd(24, "0")) as [string, string, string];
const view = (over: Partial<View> = {}): View => ({ id: "v_1", databaseId: "d_1", name: "All", type: "table", filters: [], sorts: [], hiddenPropertyIds: [], ...over });
const board = view({ type: "board", groupByPropertyId: A });

describe("positive", () => {
  it("names each field and each width that differs, and no other", () => {
    const changes: Array<[Partial<View>, string[]]> = [
      [{ name: "Mine" }, ["name"]],
      [{ type: "board", groupByPropertyId: A }, ["type", "groupByPropertyId"]],
      [{ filters: [{ propertyId: "title", operator: "isEmpty" }] }, ["filters"]],
      [{ sorts: [{ propertyId: A, direction: "asc" }] }, ["sorts"]],
      [{ hiddenPropertyIds: [B] }, ["hiddenPropertyIds"]],
      [{ columnWidths: { [A]: 200, title: 300 } }, [`width:${A}`, "width:title"]],
    ];
    for (const [change, parts] of changes) expect(viewParts(view(), view(change))).toEqual(parts);
    expect(new Set(changes.flatMap(([, parts]) => parts.filter((p) => !p.startsWith("width:"))))).toEqual(new Set(VIEW_FIELDS));
    expect(viewParts(view({ columnWidths: { [A]: 200, [B]: 90, [C]: 70 } }), view({ columnWidths: { [A]: 210, [C]: 70 } }))).toEqual([`width:${A}`, `width:${B}`]);
  });

  it("applies only the parts named, so two people's changes to one view both stay", () => {
    const stored = view({ filters: [{ propertyId: A, operator: "isEmpty" }], columnWidths: { [A]: 100, [B]: 200 } });
    const mine = view({ name: "Mine", columnWidths: { [A]: 150 } });
    expect(withViewParts(stored, mine, [`width:${A}`])).toEqual({ ...stored, columnWidths: { [A]: 150, [B]: 200 } });
    expect(withViewParts(stored, mine, ["name"])).toEqual({ ...stored, name: "Mine" });
    // A width taken away, and a board made a table.
    expect(withViewParts(stored, mine, [`width:${B}`])).toEqual({ ...stored, columnWidths: { [A]: 100 } });
    expect(withViewParts(board, view(), ["type", "groupByPropertyId"])).toEqual(view());
  });

  it("names and applies each column's total by itself, beside its width (decision 0172)", () => {
    const stored = view({ columnWidths: { [A]: 100 }, columnTotals: { [A]: "sum", [B]: "filled" } });
    const mine = view({ columnTotals: { [A]: "average", title: "rows" } });
    expect(viewParts(stored, mine)).toEqual([`width:${A}`, `total:${A}`, `total:${B}`, "total:title"]);
    expect(withViewParts(stored, mine, [`total:${A}`, "total:title"])).toEqual({ ...stored, columnTotals: { [A]: "average", [B]: "filled", title: "rows" } });
    expect(withViewParts(stored, mine, [`total:${B}`])).toEqual({ ...stored, columnTotals: { [A]: "sum" } });
    expect(withViewParts(stored, view(), [`total:${A}`, `total:${B}`])).toEqual(view({ columnWidths: { [A]: 100 } }));
    expect(mapColumns(stored, (c) => (c === A ? C : undefined))).toEqual(view({ columnWidths: { [C]: 100 }, columnTotals: { [C]: "sum" } }));
    expect(namedColumns(stored)).toEqual([A, A, B]);
  });

  it("keeps what a view held by column where it comes without, and takes what it comes with", () => {
    const held = view({ columnWidths: { [A]: 100 }, columnTotals: { [A]: "sum" } });
    expect(keepColumns(view({ name: "Old app" }), held)).toEqual({ ...held, name: "Old app" });
    expect(keepColumns(view({ columnWidths: { title: 200 } }), held)).toEqual(view({ columnWidths: { title: 200 }, columnTotals: { [A]: "sum" } }));
    const without = view();
    expect(keepColumns(without, view())).toBe(without);
  });

  it("gives back the view it was compared with, whatever changed", () => {
    const all = [view({ columnTotals: { title: "rows", [B]: "sum" } }), view({ columnTotals: { [B]: "average" }, columnWidths: { [B]: 90 } }), view(), board, view({ name: "x", columnWidths: { title: 400 } }), view({ columnWidths: { [A]: 60, [B]: 800 }, hiddenPropertyIds: [A, B], sorts: [{ propertyId: "title", direction: "desc" }] })];
    for (const before of all) for (const after of all) expect(withViewParts(before, after, viewParts(before, after))).toEqual(after);
  });

  it("renames a copied view's columns and leaves out those that don't go with it", () => {
    expect(mapColumns(view({ columnWidths: { [A]: 100, [B]: 200, title: 300 } }), (c) => (c === A ? C : c === "title" ? c : undefined))).toEqual(view({ columnWidths: { [C]: 100, title: 300 } }));
  });
});

describe("negative", () => {
  it("knows no other part", () => {
    for (const part of [...VIEW_FIELDS, `width:${A}`, "width:title", `total:${A}`, "total:title"]) expect(isViewPart(part)).toBe(true);
    for (const part of ["", "id", "databaseId", "columnWidths", "columnTotals", "width", "width:", "total", "total:", "totals:title", "Name", "filters "]) expect(isViewPart(part)).toBe(false);
    // And one it doesn't know changes nothing.
    expect(withViewParts(view(), view({ id: "v_2", databaseId: "d_2" }), ["id", "databaseId", "columnWidths"])).toEqual(view());
  });

  it("refuses a width that isn't a whole number in bounds, or is for no column", () => {
    for (const width of [0, -5, 1.5, MAX_STORED_WIDTH + 1, "200", null, Number.NaN, Number.POSITIVE_INFINITY]) expect(View.safeParse({ ...view(), columnWidths: { [A]: width } }).success).toBe(false);
    for (const column of ["", "Title", "nope", "p_x", `${A} `]) expect(View.safeParse({ ...view(), columnWidths: { [column]: 200 } }).success).toBe(false);
    for (const widths of [[], "wide", 5, null]) expect(View.safeParse({ ...view(), columnWidths: widths }).success).toBe(false);
  });

  it("refuses a total that isn't a short word, or is for no column, and takes one it has never heard of", () => {
    for (const kind of ["", " ", "sum of all", "a".repeat(31), "<b>", "1", 5, null, {}]) expect(View.safeParse({ ...view(), columnTotals: { [A]: kind } }).success).toBe(false);
    for (const column of ["", "Title", "nope", `${A} `]) expect(View.safeParse({ ...view(), columnTotals: { [column]: "sum" } }).success).toBe(false);
    for (const totals of [[], "sum", 5, null]) expect(View.safeParse({ ...view(), columnTotals: totals }).success).toBe(false);
    for (const kind of ["sum", "median", "a".repeat(30)]) expect(View.parse(view({ columnTotals: { [A]: kind } })).columnTotals).toEqual({ [A]: kind });
  });

  it("isn't fooled by a column named as something every object has", () => {
    expect(withViewParts(view(), view({ columnWidths: {} }), ["width:constructor", "width:__proto__", "width:toString", "total:constructor"])).toEqual(view());
  });
});

describe("edge cases", () => {
  it("leaves widths out where there are none, never an empty list or a default", () => {
    expect("columnWidths" in View.parse(view())).toBe(false);
    expect("columnWidths" in withViewParts(view({ columnWidths: { [A]: 100 } }), view(), [`width:${A}`])).toBe(false);
    expect("columnWidths" in mapColumns(view({ columnWidths: { [A]: 100 } }), () => undefined)).toBe(false);
    expect(viewParts(view(), view({ columnWidths: {} }))).toEqual([]);
    const without = view();
    expect(mapColumns(without, () => undefined)).toBe(without);
  });

  it("leaves totals out where there are none, and takes as many as its limit, dropping the earliest of more", () => {
    expect("columnTotals" in View.parse(view())).toBe(false);
    expect("columnTotals" in mapColumns(view({ columnTotals: { [A]: "sum" } }), () => undefined)).toBe(false);
    const totals = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p_${String(i).padStart(22, "0")}`, "sum"]));
    expect(View.safeParse(view({ columnTotals: totals(MAX_COLUMN_TOTALS) })).success).toBe(true);
    expect(View.safeParse(view({ columnTotals: totals(MAX_COLUMN_TOTALS + 1) })).success).toBe(false);
    const next = withViewParts(view({ columnTotals: totals(MAX_COLUMN_TOTALS) }), view({ columnTotals: { [A]: "sum" } }), [`total:${A}`]);
    expect(Object.keys(next.columnTotals!)).toHaveLength(MAX_COLUMN_TOTALS);
    expect(next.columnTotals![A]).toBe("sum");
  });

  it("takes widths up to its limits, and drops the earliest of more", () => {
    const widths = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p_${String(i).padStart(22, "0")}`, 100]));
    expect(View.safeParse(view({ columnWidths: widths(MAX_COLUMN_WIDTHS) })).success).toBe(true);
    expect(View.safeParse(view({ columnWidths: widths(MAX_COLUMN_WIDTHS + 1) })).success).toBe(false);
    for (const width of [1, MAX_STORED_WIDTH]) expect(View.safeParse(view({ columnWidths: { [A]: width } })).success).toBe(true);
    const next = withViewParts(view({ columnWidths: widths(MAX_COLUMN_WIDTHS) }), view({ columnWidths: { [A]: 300 } }), [`width:${A}`]);
    expect(View.safeParse(next).success).toBe(true);
    expect(next.columnWidths![A]).toBe(300);
    expect(next.columnWidths![`p_${"0".repeat(22)}`]).toBeUndefined();
  });

  it("sees no change in the same settings with their keys in another order", () => {
    const filter = { propertyId: A, operator: "equals" as const, value: "x" };
    expect(viewParts(view({ filters: [filter], columnWidths: { [A]: 1, [B]: 2 } }), view({ filters: [{ value: "x", operator: "equals", propertyId: A }], columnWidths: { [B]: 2, [A]: 1 } }))).toEqual([]);
    // Sorts and filters go by their order.
    const sorts = [{ propertyId: A, direction: "asc" as const }, { propertyId: B, direction: "asc" as const }];
    expect(viewParts(view({ sorts }), view({ sorts: [...sorts].reverse() }))).toEqual(["sorts"]);
  });

  it("changes neither view it is given", () => {
    const [base, from] = [view({ columnWidths: { [A]: 100 } }), view({ name: "n", columnWidths: { [A]: 200 } })];
    const before = JSON.stringify([base, from]);
    withViewParts(base, from, ["name", `width:${A}`]);
    mapColumns(base, () => "title");
    expect(JSON.stringify([base, from])).toBe(before);
  });
});
