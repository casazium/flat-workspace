import type { Property } from "@workspace/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { newProperty, type DatabaseRow } from "../rows/databases.ts";
import type { Person } from "./cells.ts";
import { applyView, boardColumns, newFilter, OPERATORS, placement, TITLE_PROPERTY, viewProperties, viewProperty, type Filter, type Sort } from "./views.ts";

/** What a view shows (M3 PR 4): filters on every type a person edits, sorts with blanks last, board columns, and rows moved by hand. */
const pid = (name: string) => `p_${name.padEnd(22, "0")}`;
const options = [
  { id: "o_todo", name: "To do" },
  { id: "o_done", name: "Done" },
];
const P = {
  text: newProperty(pid("text"), "Notes", "text"),
  number: newProperty(pid("number"), "Cost", "number"),
  select: { ...newProperty(pid("select"), "Status", "select"), options } as Property,
  multi: { ...newProperty(pid("multi"), "Tags", "multiSelect"), options } as Property,
  date: newProperty(pid("date"), "Due", "date"),
  checkbox: newProperty(pid("check"), "Shipped", "checkbox"),
  person: newProperty(pid("person"), "Owner", "person"),
  url: newProperty(pid("url"), "Link", "url"),
  gone: { ...newProperty(pid("gone"), "Old", "text"), deletedAt: "2026-12-01T00:00:00.000Z" } as Property,
  formula: { id: pid("formula"), name: "Total", version: 0, deletedAt: null, type: "formula" } as Property,
};
const PEOPLE: Person[] = [
  { id: "u_zed", name: "Zed" },
  { id: "u_ada", name: "Ada" },
];
const properties = Object.values(P).map((property, i) => ({ property, position: `a${i}` }));
let n = 0;
const row = (title: string, cells: Record<string, unknown> = {}, sortKey = `a${String(n++).padStart(4, "0")}`): DatabaseRow => ({ id: `r_${title}`, title, icon: null, sortKey, cells, unconverted: {} });
const ROWS = [
  row("alpha", { [P.text.id]: "Call the PLANNER", [P.number.id]: 10, [P.select.id]: "o_todo", [P.multi.id]: ["o_todo", "o_done"], [P.date.id]: "2026-12-01", [P.checkbox.id]: true, [P.person.id]: "u_zed", [P.url.id]: "https://example.com/a" }),
  row("bravo", { [P.text.id]: "nothing", [P.number.id]: 2.5, [P.select.id]: "o_done", [P.multi.id]: ["o_done"], [P.date.id]: "2026-12-20", [P.person.id]: "u_ada" }),
  row("charlie", {}),
  row("delta", { [P.number.id]: -4, [P.select.id]: "o_stale", [P.date.id]: "2027-01-05", [P.checkbox.id]: false }),
];
const data = { properties, rows: ROWS };
const titles = (filters: Filter[] = [], sorts: Sort[] = [], rows = ROWS) => applyView({ properties, rows }, { filters, sorts }, PEOPLE).rows.map((r) => r.title);
const f = (property: Property, operator: Filter["operator"], value?: unknown): Filter => ({ propertyId: property.id, operator, ...(value === undefined ? {} : { value }) });

describe("positive", () => {
  it("filters every type a person edits, and the row's name", () => {
    expect(titles([f(P.text, "contains", "planner")])).toEqual(["alpha"]);
    expect(titles([f(P.text, "equals", "nothing")])).toEqual(["bravo"]);
    expect(titles([f(P.text, "isEmpty")])).toEqual(["charlie", "delta"]);
    expect(titles([f(P.number, "greaterThan", 2.5)])).toEqual(["alpha"]);
    expect(titles([f(P.number, "lessThan", 3)])).toEqual(["bravo", "delta"]);
    expect(titles([f(P.number, "notEquals", 10)])).toEqual(["bravo", "delta"]);
    expect(titles([f(P.select, "equals", "o_done")])).toEqual(["bravo"]);
    expect(titles([f(P.select, "isEmpty")])).toEqual(["charlie", "delta"]);
    expect(titles([f(P.multi, "contains", "o_todo")])).toEqual(["alpha"]);
    expect(titles([f(P.multi, "notEquals", "o_todo")])).toEqual(["bravo", "charlie", "delta"]);
    expect(titles([f(P.date, "before", "2026-12-20")])).toEqual(["alpha"]);
    expect(titles([f(P.date, "after", "2026-12-20")])).toEqual(["delta"]);
    expect(titles([f(P.date, "equals", "2026-12-20")])).toEqual(["bravo"]);
    expect(titles([f(P.checkbox, "equals", true)])).toEqual(["alpha"]);
    expect(titles([f(P.checkbox, "equals", false)])).toEqual(["bravo", "charlie", "delta"]);
    expect(titles([f(P.person, "contains", "u_ada")])).toEqual(["bravo"]);
    expect(titles([f(P.url, "contains", "example")])).toEqual(["alpha"]);
    expect(titles([f(TITLE_PROPERTY, "contains", "LT")])).toEqual(["delta"]);
    // Every filter must match.
    expect(titles([f(P.number, "greaterThan", 0), f(P.select, "equals", "o_done")])).toEqual(["bravo"]);
  });

  it("sorts each way with blanks last, by name, and by several properties before the manual order", () => {
    expect(titles([], [{ propertyId: P.number.id, direction: "asc" }])).toEqual(["delta", "bravo", "alpha", "charlie"]);
    expect(titles([], [{ propertyId: P.number.id, direction: "desc" }])).toEqual(["alpha", "bravo", "delta", "charlie"]);
    expect(titles([], [{ propertyId: "title", direction: "desc" }])).toEqual(["delta", "charlie", "bravo", "alpha"]);
    // People by name: Ada before Zed.
    expect(titles([], [{ propertyId: P.person.id, direction: "asc" }])).toEqual(["bravo", "alpha", "charlie", "delta"]);
    // A select sorts by its option's name, as formulas read it (semantics, section 7); a stale option is blank.
    expect(titles([], [{ propertyId: P.select.id, direction: "asc" }])).toEqual(["bravo", "alpha", "charlie", "delta"]);
    // Ties on the first sort go to the second, then to the manual order.
    expect(titles([], [{ propertyId: P.checkbox.id, direction: "asc" }, { propertyId: P.number.id, direction: "desc" }])).toEqual(["bravo", "delta", "charlie", "alpha"]);
    expect(titles([], [{ propertyId: P.checkbox.id, direction: "asc" }])).toEqual(["bravo", "charlie", "delta", "alpha"]);
    // No sorts: the manual order.
    expect(titles()).toEqual(["alpha", "bravo", "charlie", "delta"]);
  });

  it("makes board columns: No value first, then each option in its order", () => {
    const columns = boardColumns(P.select, ROWS);
    expect(columns.map((c) => [c.optionId, c.name, c.rows.map((r) => r.title)])).toEqual([
      [null, "No value", ["charlie", "delta"]],
      ["o_todo", "To do", ["alpha"]],
      ["o_done", "Done", ["bravo"]],
    ]);
  });

  it("places a moved row between its new neighbours, and leaves everyone else's key alone", () => {
    const order = [
      { id: "a", sortKey: "a0000" },
      { id: "b", sortKey: "a0001" },
      { id: "c", sortKey: "a0002" },
    ];
    expect(placement(order, "c", 0)).toEqual([{ id: "c", sortKey: expect.any(String) }]);
    expect(placement(order, "c", 0)[0]!.sortKey < "a0000").toBe(true);
    expect(placement(order, "a", 1)).toEqual([{ id: "a", sortKey: "a0001V" }]);
    expect(placement(order, "a", 2)).toEqual([{ id: "a", sortKey: "a0003" }]);
    // A row from elsewhere (another board column) goes where it is dropped.
    expect(placement(order, "z", 1)).toEqual([{ id: "z", sortKey: "a0000V" }]);
  });

  it("offers the name and every live property, and a new filter on each with its first operator", () => {
    expect(viewProperties(data).map((p) => p.name)).toEqual(["Name", "Notes", "Cost", "Status", "Tags", "Due", "Shipped", "Owner", "Link", "Total"]);
    expect(newFilter(P.number)).toEqual({ propertyId: P.number.id, operator: "equals" });
    expect(newFilter(TITLE_PROPERTY)).toEqual({ propertyId: "title", operator: "contains" });
    expect(Object.keys(OPERATORS).sort()).toEqual(["checkbox", "date", "formula", "multiSelect", "number", "person", "relation", "rollup", "select", "text", "url"]);
  });
});

describe("negative", () => {
  it("leaves out, and notes, a filter whose property is gone or has no results to read, whose operator doesn't fit, or with no value", () => {
    const result = applyView(
      data,
      {
        filters: [f(P.gone, "isEmpty"), f(P.formula, "isEmpty"), f(P.checkbox, "contains", "x"), f(P.text, "contains"), f(P.text, "contains", ""), { propertyId: pid("unknown"), operator: "isEmpty" }],
        sorts: [],
      },
      PEOPLE,
    );
    expect(result.rows).toHaveLength(4);
    expect(result.notes).toEqual([
      { index: 0, reason: "gone" },
      { index: 1, reason: "gone" },
      { index: 2, reason: "operator" },
      { index: 3, reason: "incomplete" },
      { index: 4, reason: "incomplete" },
      { index: 5, reason: "gone" },
    ]);
    expect(viewProperty(data, P.gone.id)).toBeUndefined();
    // A formula is a view property; with no results given (computed is null), its filter can't apply.
    expect(viewProperty(data, P.formula.id)).toBe(P.formula);
  });

  it("matches nothing with a value that doesn't fit the property's type, and says so (semantics, section 7)", () => {
    const result = applyView(data, { filters: [f(P.number, "equals", "ten")], sorts: [] }, PEOPLE);
    expect(result.rows).toEqual([]);
    expect(result.notes).toEqual([{ index: 0, reason: "undecodable" }]);
  });

  it("ignores a sort on a property that's gone, and refuses a place with no room", () => {
    expect(titles([], [{ propertyId: P.gone.id, direction: "desc" }, { propertyId: pid("unknown"), direction: "asc" }])).toEqual(["alpha", "bravo", "charlie", "delta"]);
    expect(() => placement([{ id: "a", sortKey: "a0000" }, { id: "b", sortKey: "a00000" }, { id: "c", sortKey: "a1" }], "c", 1)).toThrow(RangeError);
    expect(() => placement([{ id: "a", sortKey: "" }, { id: "b", sortKey: "a1" }], "b", 0)).toThrow(RangeError);
  });

  it("reads cells that don't fit their property as blanks or errors, never as matches", () => {
    const odd = [row("odd", { [P.number.id]: "12", [P.multi.id]: "o_todo", [P.person.id]: 7, [P.text.id]: { x: 1 }, [P.select.id]: ["o_todo"] })];
    expect(titles([f(P.number, "equals", 12)], [], odd)).toEqual([]);
    expect(titles([f(P.multi, "contains", "o_todo")], [], odd)).toEqual([]);
    expect(titles([f(P.person, "contains", "7")], [], odd)).toEqual([]);
    expect(titles([f(P.select, "equals", "o_todo")], [], odd)).toEqual([]);
    expect(titles([f(P.text, "contains", "x")], [], odd)).toEqual(["odd"]);
    expect(titles([], [{ propertyId: P.person.id, direction: "asc" }], odd)).toEqual(["odd"]);
  });
});

describe("edge cases", () => {
  it("shows nothing of no rows, and one row as it is", () => {
    expect(titles([f(P.text, "isEmpty")], [{ propertyId: "title", direction: "asc" }], [])).toEqual([]);
    expect(titles([], [{ propertyId: "title", direction: "asc" }], [ROWS[2]!])).toEqual(["charlie"]);
    expect(boardColumns(P.select, []).map((c) => c.rows)).toEqual([[], [], []]);
    expect(placement([], "a", 0)).toEqual([{ id: "a", sortKey: "a0000" }]);
    expect(placement([{ id: "a", sortKey: "a0000" }], "a", 0)).toEqual([]);
  });

  it("puts an untitled row and an unknown person last, as blanks, and folds case in contains", () => {
    const rows = [row(""), row("b"), row("A", { [P.person.id]: "u_gone" }), row("c", { [P.person.id]: "u_ada" })];
    expect(titles([], [{ propertyId: "title", direction: "asc" }], rows)).toEqual(["A", "b", "c", ""]);
    expect(titles([], [{ propertyId: "title", direction: "desc" }], rows)).toEqual(["c", "b", "A", ""]);
    expect(titles([], [{ propertyId: P.person.id, direction: "asc" }], rows)[0]).toBe("c");
    expect(titles([f(TITLE_PROPERTY, "contains", "a")], [], rows)).toEqual(["A"]);
  });

  it("keeps a board without options to No value, and a board on a property that isn't a select the same", () => {
    expect(boardColumns({ ...P.select, options: [] } as Property, ROWS).map((c) => c.rows.length)).toEqual([4]);
    expect(boardColumns(P.text, ROWS).map((c) => c.name)).toEqual(["No value"]);
  });

  it("moves a row among rows that share a key, giving them keys after it so the order holds", () => {
    const order = [
      { id: "a", sortKey: "a0000" },
      { id: "b", sortKey: "a0001" },
      { id: "c", sortKey: "a0001" },
      { id: "d", sortKey: "a0002" },
    ];
    const writes = placement(order, "d", 2);
    expect(writes.map((w) => w.id)).toEqual(["d", "c"]);
    const keys = new Map(order.map((r) => [r.id, r.sortKey]));
    for (const w of writes) keys.set(w.id, w.sortKey);
    expect([...keys].sort(([ia, ka], [ib, kb]) => (ka < kb ? -1 : ka > kb ? 1 : ia < ib ? -1 : 1)).map(([id]) => id)).toEqual(["a", "b", "d", "c"]);
  });

  it("puts any row anywhere in any order, ties included, and the order reads back as asked", () => {
    const keyChar = fc.constantFrom(..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");
    const key = fc.array(keyChar, { minLength: 1, maxLength: 4 }).map((cs) => cs.join("")).filter((k) => !k.endsWith("0"));
    fc.assert(
      fc.property(fc.array(key, { minLength: 1, maxLength: 12 }), fc.nat(), fc.nat(), (keys, pick, to) => {
        const byOrder = (a: { id: string; sortKey: string }, b: { id: string; sortKey: string }) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1);
        const order = keys.map((sortKey, i) => ({ id: `r${String(i).padStart(2, "0")}`, sortKey })).sort(byOrder);
        const moved = order[pick % order.length]!.id;
        const index = to % order.length;
        const expected = order.filter((r) => r.id !== moved).map((r) => r.id);
        expected.splice(index, 0, moved);
        const keyOf = new Map(order.map((r) => [r.id, r.sortKey]));
        for (const w of placement(order, moved, index)) keyOf.set(w.id, w.sortKey);
        expect([...keyOf].map(([id, sortKey]) => ({ id, sortKey })).sort(byOrder).map((r) => r.id)).toEqual(expected);
      }),
      { numRuns: 1000 },
    );
  });
});
