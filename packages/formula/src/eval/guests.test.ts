import type { FormulaDefinition, Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { cellKey, evaluate, formulaGraphStatus, type EvaluateInput, type EvaluationResult, type GraphStatus, type RowSource, type SchemaSnapshot, type StoredValue } from "./evaluate.ts";
import { errorValue, type Cell, type Value } from "./value.ts";
import type { ZoneData } from "./zone.ts";

/**
 * Database guests and the server's graph status (formula semantics, sections 9a and 12; M3 PR 6c).
 *
 * The leak-surface rule: a guest's results are over their read set only, and unreadable targets are omitted and raise
 * nothing. Each diff test evaluates a full-access member on the whole workspace, and a guest holding only the
 * databases shared with them plus the server's status. The guest's cells must equal the member's on the same data
 * with the unreadable database's rows and links removed: then nothing unreadable reached them but the graph facts the
 * section allows (a cycle, too much depth, a deleted piece, date-typing), as fixed codes.
 */

const UTC: ZoneData = { name: "UTC", tzdataVersion: "test", initialOffsetSec: 0, transitions: [] };
const id = (name: string) => `p_${name.padEnd(22, "x")}`;
const base = { version: 0, deletedAt: null };
const text = (name: string): Property => ({ ...base, id: id(name), name, type: "text" });
const number = (name: string): Property => ({ ...base, id: id(name), name, type: "number", format: "plain" });
const date = (name: string): Property => ({ ...base, id: id(name), name, type: "date" });
const formula = (name: string): Property => ({ ...base, id: id(name), name, type: "formula" });
const relation = (name: string, targetDatabaseId: string): Property => ({ ...base, id: id(name), name, type: "relation", targetDatabaseId }) as Property;
const rollup = (name: string, relationPropertyId: string, targetPropertyId: string, aggregate: string): Property =>
  ({ ...base, id: id(name), name, type: "rollup", relationPropertyId, targetPropertyId, aggregate }) as Property;

type RowData = { db: string; values?: Record<string, StoredValue>; edges?: Record<string, string[]> };
const source = (rows: Record<string, RowData>): RowSource => ({
  rowIds: (db) => Object.keys(rows).filter((r) => rows[r]!.db === db),
  getValue: (r, p) => rows[r]?.values?.[p] ?? null,
  getEdges: (r, p) => rows[r]?.edges?.[p] ?? [],
});
const definition = (propertyId: string, databaseId: string, source: string, extra: Partial<FormulaDefinition> = {}): FormulaDefinition => ({
  propertyId,
  databaseId,
  languageVersion: 1,
  source,
  rev: 0,
  disabled: false,
  updatedBy: null,
  updatedAt: "2026-12-10T00:00:00.000Z",
  ...extra,
});
const ref = (name: string) => `[#${id(name)}]`;

/**
 * The workspace: A and C are shared with the guest, B isn't. A rolls up from both; A and B roll up from each other in
 * cycle (aLoop, B's bLoop, aLoopF) the guest can't see; B's dates make A's latest-date rollup date-typed.
 */
const A = [text("aTitle"), number("aN"), relation("aToB", "B"), relation("aToC", "C"), rollup("aSumB", id("aToB"), id("bN"), "sum"), rollup("aSumC", id("aToC"), id("cN"), "sum"), rollup("aCountB", id("aToB"), id("bN"), "count"), rollup("aLatestB", id("aToB"), id("bD"), "max"), rollup("aLoop", id("aToB"), id("bLoop"), "sum"), formula("aTotal"), formula("aDouble"), formula("aNames"), formula("aLoopPlus"), formula("aLoopF")];
const B = [text("bTitle"), number("bN"), date("bD"), relation("bToA", "A"), rollup("bLoop", id("bToA"), id("aLoopF"), "sum")];
const C = [text("cTitle"), number("cN")];
const database = (dbId: string, properties: Property[]) => ({ id: dbId, titlePropertyId: properties[0]!.id, properties });
const FULL: SchemaSnapshot = { databases: [database("A", A), database("B", B), database("C", C)] };
const SHARED: SchemaSnapshot = { databases: [database("A", A), database("C", C)] };
const DEFINITIONS = [
  definition(id("aTotal"), "A", `${ref("aSumB")}+${ref("aSumC")}+${ref("aN")}`),
  definition(id("aDouble"), "A", `${ref("aN")}*2`),
  definition(id("aNames"), "A", `${ref("aToB")}&"|"&${ref("aToC")}`),
  definition(id("aLoopPlus"), "A", `${ref("aLoop")}+1`),
  // In the cycle with aLoop and B's bLoop: a formula of A the guest's schema can't place in it.
  definition(id("aLoopF"), "A", `${ref("aLoop")}*2`),
];
const ROWS: Record<string, RowData> = {
  a1: { db: "A", values: { [id("aTitle")]: "One", [id("aN")]: 1 }, edges: { [id("aToB")]: ["b1", "b2"], [id("aToC")]: ["c1"] } },
  a2: { db: "A", values: { [id("aTitle")]: "Two", [id("aN")]: 2 }, edges: { [id("aToC")]: ["c1", "c2"] } },
  b1: { db: "B", values: { [id("bTitle")]: "Secret", [id("bN")]: 100, [id("bD")]: "2026-12-01" }, edges: { [id("bToA")]: ["a1"] } },
  b2: { db: "B", values: { [id("bTitle")]: "Hidden", [id("bN")]: 200, [id("bD")]: "2026-12-31" } },
  c1: { db: "C", values: { [id("cTitle")]: "Open", [id("cN")]: 10 } },
  c2: { db: "C", values: { [id("cTitle")]: "Public", [id("cN")]: 20 } },
};

/** The rows a guest of A and C holds: no row of B, and no link to one. */
function readable(rows: Record<string, RowData>, hidden: ReadonlySet<string>): Record<string, RowData> {
  const out: Record<string, RowData> = {};
  for (const [rowId, row] of Object.entries(rows)) {
    if (hidden.has(row.db)) continue;
    const edges = Object.fromEntries(Object.entries(row.edges ?? {}).map(([p, targets]) => [p, targets.filter((t) => !hidden.has(rows[t]?.db ?? ""))]));
    out[rowId] = { ...row, edges };
  }
  return out;
}

const definitionsOf = (list: FormulaDefinition[]) => new Map(list.map((d) => [d.propertyId, d]));
function run(schema: SchemaSnapshot, rows: Record<string, RowData>, over: Partial<EvaluateInput> = {}, list = DEFINITIONS): EvaluationResult {
  return evaluate({
    schema,
    definitions: definitionsOf(list),
    rows: source(rows),
    readSet: { hash: "h" },
    principal: "member",
    clock: { nowUtcMs: Date.UTC(2026, 11, 10) },
    zone: UTC,
    maxLanguageVersion: 1,
    ...over,
  });
}
const guestRun = (over: Partial<EvaluateInput> = {}, list = DEFINITIONS, rows = ROWS) =>
  run(SHARED, readable(rows, new Set(["B"])), { principal: "databaseGuest", graphStatus: formulaGraphStatus(FULL, definitionsOf(list)), ...over }, list);
const valueOf = (cell: Cell | undefined): Value | string => (cell === undefined ? "missing" : cell.kind === "value" ? cell.value : cell.kind === "error" ? errorValue(cell.error, cell.reason) : cell.kind);
const at = (result: EvaluationResult, rowId: string, name: string) => valueOf(result.cells.get(cellKey(rowId, id(name))));

describe("positive", () => {
  it("gives a guest exactly the member's results over the guest's read set, cell for cell, fuel included", () => {
    const member = run(FULL, readable(ROWS, new Set(["B"])));
    const guest = guestRun();
    expect([...guest.cells.keys()].sort()).toEqual([...member.cells.keys()].filter((k) => !k.startsWith("b")).sort());
    for (const [key, cell] of guest.cells) expect(cell, key).toStrictEqual(member.cells.get(key));
  });

  it("omits what the guest can't read, where a member with every row sees it", () => {
    const member = run(FULL, ROWS);
    const guest = guestRun();
    // The diff is not vacuous: B's rows change the member's results, and none of them reaches the guest.
    expect(at(member, "a1", "aSumB")).toBe(300);
    expect(at(guest, "a1", "aSumB")).toBe(0);
    expect(at(member, "a1", "aCountB")).toBe(2);
    expect(at(guest, "a1", "aCountB")).toBe(0);
    expect(at(member, "a1", "aTotal")).toBe(311);
    expect(at(guest, "a1", "aTotal")).toBe(11);
    expect(at(member, "a1", "aNames")).toStrictEqual("Secret, Hidden|Open");
    expect(at(guest, "a1", "aNames")).toStrictEqual("|Open");
    // What only readable rows decide is the same for both.
    expect(at(guest, "a2", "aSumC")).toBe(30);
    expect(at(guest, "a2", "aDouble")).toBe(4);
  });

  it("takes from the server what the guest's schema can't show: a cycle through B, and a date-typed target in B", () => {
    const guest = guestRun();
    expect(at(guest, "a1", "aLoop")).toStrictEqual(errorValue("#REF!", "cycle"));
    // A formula in that cycle is static, as a member's is: no fuel spent reading the cycle.
    expect(guest.cells.get(cellKey("a1", id("aLoopF")))).toStrictEqual({ kind: "error", error: "#REF!", reason: "cycle", fuel: 0 });
    // A reader of a cyclic rollup gets the error, as a member's does.
    expect(at(guest, "a1", "aLoopPlus")).toStrictEqual(errorValue("#REF!", "cycle"));
    expect(at(guest, "a1", "aLatestB")).toStrictEqual({ t: "empty", date: true });
    expect(at(run(FULL, ROWS), "a1", "aLatestB")).not.toStrictEqual({ t: "empty", date: true });
  });

  it("computes each formula and rollup's status from the whole schema, with no rows", () => {
    const status = formulaGraphStatus(FULL, definitionsOf(DEFINITIONS));
    const ok = (dateTarget = false): GraphStatus => ({ state: "ok", effectiveVersion: 1, dateTarget });
    expect(Object.fromEntries([...status].map(([k, v]) => [k.slice(2, k.indexOf("x")), v]))).toEqual({
      aSumB: ok(),
      aSumC: ok(),
      aCountB: ok(),
      aLatestB: ok(true),
      aLoop: { state: "cycle", effectiveVersion: 1, dateTarget: false },
      aTotal: ok(),
      aDouble: ok(),
      aNames: ok(),
      aLoopPlus: ok(),
      aLoopF: { state: "cycle", effectiveVersion: 1, dateTarget: false },
      bLoop: { state: "cycle", effectiveVersion: 1, dateTarget: false },
    });
  });
});

describe("negative", () => {
  it("refuses a database guest without the server's status, and a principal it doesn't know", () => {
    expect(() => run(SHARED, ROWS, { principal: "databaseGuest" })).toThrow("a database guest needs the server's graph status");
    expect(() => run(SHARED, ROWS, { principal: "admin" as "member" })).toThrow(RangeError);
  });

  it("leaves a guest's open property calculating, and its readers, until its status arrives; closed ones evaluate", () => {
    const guest = guestRun({ graphStatus: new Map() });
    expect(at(guest, "a1", "aSumB")).toBe("calculating");
    expect(at(guest, "a1", "aTotal")).toBe("calculating");
    expect(at(guest, "a1", "aNames")).toBe("calculating");
    expect(at(guest, "a1", "aSumC")).toBe(10);
    expect(at(guest, "a1", "aDouble")).toBe(2);
  });

  it("trusts its own schema for a closed property, whatever the status says, and a member ignores the status", () => {
    const wrong = new Map<string, GraphStatus>([[id("aDouble"), { state: "cycle", effectiveVersion: 9, dateTarget: true }], [id("aSumC"), { state: "deleted", effectiveVersion: 1, dateTarget: false }]]);
    const guest = guestRun({ graphStatus: new Map([...formulaGraphStatus(FULL, definitionsOf(DEFINITIONS)), ...wrong]) });
    expect(at(guest, "a1", "aDouble")).toBe(2);
    expect(at(guest, "a1", "aSumC")).toBe(10);
    const member = run(FULL, ROWS, { graphStatus: new Map([[id("aLoop"), { state: "ok", effectiveVersion: 1, dateTarget: false }]]) });
    expect(at(member, "a1", "aLoop")).toStrictEqual(errorValue("#REF!", "cycle"));
  });

  it("reads a deleted piece in B as deleted, and a newer language version there as needing an update", () => {
    const status = formulaGraphStatus(FULL, definitionsOf(DEFINITIONS));
    status.set(id("aSumB"), { state: "deleted", effectiveVersion: 1, dateTarget: false });
    status.set(id("aCountB"), { state: "ok", effectiveVersion: 2, dateTarget: false });
    const guest = guestRun({ graphStatus: status });
    expect(at(guest, "a1", "aSumB")).toStrictEqual(errorValue("#REF!", "deleted"));
    expect(at(guest, "a1", "aTotal")).toStrictEqual(errorValue("#REF!", "deleted"));
    expect(at(guest, "a1", "aCountB")).toBe("updateRequired");
  });

  it("says deleted in the status for a rollup whose target the whole schema lacks, and still for the guest", () => {
    const gone = { databases: [database("A", A), database("B", B.filter((p) => p.id !== id("bN"))), database("C", C)] };
    const list = DEFINITIONS;
    expect(formulaGraphStatus(gone, definitionsOf(list)).get(id("aSumB"))).toEqual({ state: "deleted", effectiveVersion: 1, dateTarget: false });
    const guest = run(SHARED, readable(ROWS, new Set(["B"])), { principal: "databaseGuest", graphStatus: formulaGraphStatus(gone, definitionsOf(list)) });
    expect(at(guest, "a1", "aSumB")).toStrictEqual(errorValue("#REF!", "deleted"));
    expect(at(guest, "a1", "aSumB")).toStrictEqual(at(run(gone, readable(ROWS, new Set(["B"]))), "a1", "aSumB"));
  });
});

describe("edge cases", () => {
  it("evaluates a guest holding every database like a member, with or without statuses", () => {
    const member = run(FULL, ROWS);
    for (const graphStatus of [new Map<string, GraphStatus>(), formulaGraphStatus(FULL, definitionsOf(DEFINITIONS))]) {
      const guest = run(FULL, ROWS, { principal: "databaseGuest", graphStatus });
      for (const [key, cell] of member.cells) expect(guest.cells.get(key), key).toStrictEqual(cell);
    }
  });

  it("ignores links into B that reach the guest anyway, so nothing of B is read", () => {
    // Rows of B the guest doesn't hold are unknown to them; a stray link to one must not count or read.
    const leaky = run(SHARED, ROWS, { principal: "databaseGuest", graphStatus: formulaGraphStatus(FULL, definitionsOf(DEFINITIONS)) });
    expect(at(leaky, "a1", "aCountB")).toBe(0);
    expect(at(leaky, "a1", "aSumB")).toBe(0);
  });

  it("gives an empty workspace no statuses, and a disabled or newer formula its own version and no failure", () => {
    expect(formulaGraphStatus({ databases: [] }, new Map()).size).toBe(0);
    const list = [...DEFINITIONS.filter((d) => d.propertyId !== id("aDouble")), definition(id("aDouble"), "A", "1", { disabled: true, languageVersion: 3 })];
    expect(formulaGraphStatus(FULL, definitionsOf(list)).get(id("aDouble"))).toEqual({ state: "ok", effectiveVersion: 3, dateTarget: false });
  });

  it("marks a chain deeper than 64 through B as too deep for the guest, from the server", () => {
    // A rolls up B's last formula; B chains 65 formulas, so A's rollup is past the depth limit.
    const chain = Array.from({ length: 65 }, (_, i) => formula(`bF${i}`));
    const deepB = [...B, ...chain];
    const deepA = [...A, rollup("aDeep", id("aToB"), id(`bF${64}`), "sum")];
    const full = { databases: [database("A", deepA), database("B", deepB), database("C", C)] };
    const list = [...DEFINITIONS, ...chain.map((p, i) => definition(p.id, "B", i === 0 ? "1" : `${ref(`bF${i - 1}`)}+1`))];
    const status = formulaGraphStatus(full, definitionsOf(list));
    expect(status.get(id("aDeep"))?.state).toBe("depth");
    const guest = run({ databases: [database("A", deepA), database("C", C)] }, readable(ROWS, new Set(["B"])), { principal: "databaseGuest", graphStatus: status }, list);
    expect(at(guest, "a1", "aDeep")).toStrictEqual(errorValue("#REF!", "depth"));
  });
});
