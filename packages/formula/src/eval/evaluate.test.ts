import type { FormulaDefinition, Property } from "@workspace/schema";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluatorWorkload, fnv, runCorpusFormula } from "../evaluator-testing.ts";
import { checkCorpus, rng, type CorpusFile } from "../testing.ts";
import { cellKey, evaluate, evaluateInternal, type CellKey, type EvaluateInput, type EvaluationResult, type RowSource, type SchemaSnapshot, type StoredValue } from "./evaluate.ts";
import { FUEL_V1, type FuelKind } from "./fuel.ts";
import { DATE_EMPTY, EMPTY, errorValue, MAX_LIST_ITEMS, type Cell, type Value } from "./value.ts";
import { resetWork, WORK } from "./work.ts";
import type { ZoneData } from "./zone.ts";

const UTC: ZoneData = { name: "UTC", tzdataVersion: "test", initialOffsetSec: 0, transitions: [] };
const id = (name: string) => `p_${name.padEnd(22, "x")}`;
const base = { version: 0, deletedAt: null };

type RowData = { db: string; values?: Record<string, StoredValue>; edges?: Record<string, string[]> };

function source(rows: Record<string, RowData>): RowSource {
  return {
    rowIds: (db) => Object.keys(rows).filter((rowId) => rows[rowId]!.db === db),
    getValue: (rowId, propertyId) => rows[rowId]?.values?.[propertyId] ?? null,
    getEdges: (rowId, relationId) => rows[rowId]?.edges?.[relationId] ?? [],
  };
}

function definition(propertyId: string, text: string, extra: Partial<FormulaDefinition> = {}): FormulaDefinition {
  return { propertyId, databaseId: "db", languageVersion: 1, source: text, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-24T00:00:00.000Z", ...extra };
}

type Overrides = Partial<EvaluateInput> & { cellFuel?: number; checkEdges?: number; units?: Map<CellKey, Readonly<Record<FuelKind, number>>> };

function run(schema: SchemaSnapshot, definitions: FormulaDefinition[], rows: Record<string, RowData>, overrides: Overrides = {}): EvaluationResult {
  const { cellFuel = FUEL_V1.cellFuel, checkEdges, units, ...rest } = overrides;
  return evaluateInternal({
    schema,
    definitions: new Map(definitions.map((d) => [d.propertyId, d])),
    rows: source(rows),
    readSet: { hash: "h" },
    principal: "member",
    clock: { nowUtcMs: Date.UTC(2026, 10, 24, 12) },
    zone: UTC,
    maxLanguageVersion: 1,
    ...rest,
  }, { cellFuel, ...(units === undefined ? {} : { units }), ...(checkEdges === undefined ? {} : { checkEdges }) });
}

const valueOf = (cell: Cell | undefined): Value | string => {
  if (cell === undefined) return "missing";
  if (cell.kind === "value") return cell.value;
  if (cell.kind === "error") return errorValue(cell.error, cell.reason);
  return cell.kind;
};
const at = (result: EvaluationResult, rowId: string, propertyId: string) => valueOf(result.cells.get(cellKey(rowId, propertyId)));

const formula = (name: string): Property => ({ ...base, id: id(name), name, type: "formula" });
const number = (name: string): Property => ({ ...base, id: id(name), name, type: "number", format: "plain" });
const text = (name: string): Property => ({ ...base, id: id(name), name, type: "text" });

/** One database "db" with the given properties, titled by its first. */
const single = (...properties: Property[]): SchemaSnapshot => ({ databases: [{ id: "db", titlePropertyId: properties[0]!.id, properties }] });

/** One formula on one row, with its fuel units by kind. */
function unitsFor(schema: SchemaSnapshot, source: string, rows: Record<string, RowData>, row = "r", target = id("f")) {
  const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
  const result = run(schema, [definition(target, source)], rows, { units });
  return { units: units.get(cellKey(row, target))!, value: at(result, row, target), cell: result.cells.get(cellKey(row, target)) };
}

// ---- The corpus: every formula from the grammar design, evaluated end to end. ----

const corpusFile = JSON.parse(readFileSync(new URL("../../fixtures/corpus-expected.json", import.meta.url), "utf8")) as CorpusFile;
const pending = JSON.parse(readFileSync(new URL("../../fixtures/corpus-pending.json", import.meta.url), "utf8")) as string[];

const workload = JSON.parse(readFileSync(new URL("../../fixtures/evaluator-workload.json", import.meta.url), "utf8")) as { hash: number; passes: number; cells: number };

describe("the evaluator", () => {
  describe("positive", () => {
    it("the public evaluate fixes cellFuel and defaults passFuel, giving the same reuse key either way", () => {
      const schema = single(number("a"), formula("b"));
      const input: EvaluateInput = { schema, definitions: new Map([[id("b"), definition(id("b"), `[#${id("a")}]*2`)]]), rows: source({ r: { db: "db", values: { [id("a")]: 2 } } }), readSet: { hash: "h" }, principal: "member", clock: { nowUtcMs: 0 }, zone: UTC, maxLanguageVersion: 1 };
      const omitted = evaluate(input);
      const explicit = evaluate({ ...input, budgets: { passFuel: FUEL_V1.passFuel } });
      expect(at(omitted, "r", id("b"))).toBe(4);
      expect(omitted.state.key).toBe(explicit.state.key);
      expect(evaluate({ ...input, budgets: {} }).state.key).toBe(omitted.state.key);
      expect(evaluate({ ...input, budgets: { passFuel: 5 } }).state.key).not.toBe(omitted.state.key);
    });

    it("charges an evaluated cell one `cell`, inside its reported fuel, and nothing for a reused or static cell", () => {
      const schema = single(number("a"), formula("f"), formula("off"));
      const rows = { r: { db: "db", values: { [id("a")]: 1 } } };
      const { units, cell } = unitsFor(schema, "1", rows);
      expect(units).toMatchObject({ cell: 1, node: 1 });
      expect(cell).toMatchObject({ kind: "value", fuel: FUEL_V1.costs.cell + FUEL_V1.costs.node });
      const first = run(schema, [definition(id("f"), "1"), definition(id("off"), "1", { disabled: true })], rows);
      const units2 = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
      const second = run(schema, [definition(id("f"), "1"), definition(id("off"), "1", { disabled: true })], rows, { previous: first.state, dirty: [], units: units2 });
      expect(units2.size).toBe(0);
      expect(second.cells.get(cellKey("r", id("f")))).toBe(first.cells.get(cellKey("r", id("f"))));
      expect(at(second, "r", id("off"))).toStrictEqual(errorValue("#N/A", "disabled"));
    });

    it("charges decimal sums per addition, counting the running total, and integers not at all", () => {
      const f = (expr: string) => unitsFor(single(formula("f")), expr, { r: { db: "db" } }).units.nonIntegerAdd;
      expect(f("SUM(1;2;3)")).toBe(0);
      expect(f("SUM(0.5;1;2;3)")).toBe(4);
      expect(f("SUM(1;2;0.5;3)")).toBe(2);
      expect(f("AVERAGE(0.5;1)")).toBe(2);
      // MEDIAN adds the halves of its two middle values, so 1 and 1.5 for these.
      expect(f("MEDIAN(1;2;3;4)")).toBe(1);
      expect(f("MEDIAN(2;4;6;8)")).toBe(0);
      expect(f("MEDIAN(1;2;3)")).toBe(0);
      // A 10,000-row SUM rollup over prices pays for every exact addition; over whole numbers, none.
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("v"), properties: [number("v")] },
          {
            id: "db",
            titlePropertyId: id("name"),
            properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "items" }, { ...base, id: id("total"), name: "total", type: "rollup", relationPropertyId: id("link"), targetPropertyId: id("v"), aggregate: "sum" }],
          },
        ],
      };
      const sumUnits = (value: (i: number) => number) => {
        const rows: Record<string, RowData> = { r: { db: "db", edges: { [id("link")]: [] } } };
        for (let i = 0; i < 10_000; i++) {
          rows[`i${i}`] = { db: "items", values: { [id("v")]: value(i) } };
          rows.r!.edges![id("link")]!.push(`i${i}`);
        }
        const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
        const result = run(schema, [], rows, { units });
        return { units: units.get(cellKey("r", id("total")))!, value: at(result, "r", id("total")) };
      };
      const decimals = sumUnits((i) => i + 0.25);
      const wholes = sumUnits((i) => i);
      expect(decimals.value).toBe(49_997_500);
      expect(decimals.units).toMatchObject({ nonIntegerAdd: 10_000, rollupRow: 10_000 });
      expect(wholes.units).toMatchObject({ nonIntegerAdd: 0, rollupRow: 10_000 });
    });

    it("charges whole Lists at their full size: DATEVALUE, MIN over Dates and MEDIAN", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("day"), properties: [{ ...base, id: id("day"), name: "day", type: "date" }, number("v")] },
          {
            id: "db",
            titlePropertyId: id("name"),
            properties: [
              text("name"),
              { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "items" },
              { ...base, id: id("days"), name: "days", type: "rollup", relationPropertyId: id("link"), targetPropertyId: id("day"), aggregate: "showAll" },
              { ...base, id: id("nums"), name: "nums", type: "rollup", relationPropertyId: id("link"), targetPropertyId: id("v"), aggregate: "showAll" },
              formula("f"),
            ],
          },
        ],
      };
      const rows: Record<string, RowData> = { r: { db: "db", edges: { [id("link")]: [] } } };
      for (let i = 0; i < MAX_LIST_ITEMS; i++) {
        rows[`i${i}`] = { db: "items", values: { [id("day")]: new Date(Date.UTC(2000, 0, 1) + ((i * 7919) % MAX_LIST_ITEMS) * 86_400_000).toISOString().slice(0, 10), [id("v")]: (i * 7919) % MAX_LIST_ITEMS } };
        rows.r!.edges![id("link")]!.push(`i${i}`);
      }
      const units = (expr: string) => unitsFor(schema, expr, rows).units;
      expect(units(`DATEVALUE([#${id("days")}])`).textPer16CodePoints).toBeGreaterThanOrEqual(Math.floor((MAX_LIST_ITEMS * 12) / 16));
      // MIN over Dates promotes both sides of every comparison.
      expect(units(`MIN([#${id("days")}])`).zoneLookup).toBeGreaterThanOrEqual(2 * (MAX_LIST_ITEMS - 1));
      // MEDIAN pays for its sort in `sortStep`: n times a quarter of the bit length of n (14 bits, so 4). Its argument
      // pays n list items.
      expect(units(`MEDIAN([#${id("nums")}])`)).toMatchObject({ listItem: MAX_LIST_ITEMS, sortStep: MAX_LIST_ITEMS * 4 });
      expect(at(run(schema, [definition(id("f"), `MEDIAN([#${id("nums")}])`)], rows), "r", id("f"))).toBe(4999.5);
    });

    it("charges a zone lookup for every Date promoted and every DateTime formatted", () => {
      const schema = single(formula("f"));
      const lookups = (expr: string) => unitsFor(schema, expr, { r: { db: "db" } }).units.zoneLookup;
      // Constructing a DateTime resolves a local time once; comparing it with a Date promotes the Date once.
      expect(lookups("DB.DATETIME(2024;1;1;12;0;0)")).toBe(1);
      expect(lookups("DATE(2024;1;1)<DB.DATETIME(2024;1;1;12;0;0)")).toBe(2);
      expect(lookups("DATE(2024;1;1)<DATE(2024;1;2)")).toBe(0);
      expect(lookups('DB.DATETIME(2024;1;1;12;0;0)&""')).toBe(2);
      expect(lookups("MAX(DATE(2024;1;1);DB.DATETIME(2024;1;1;12;0;0))")).toBe(2);
      expect(lookups("TODAY()")).toBe(1);
      expect(lookups("NOW()")).toBe(0);
    });

    it("charges MOD, CEILING and FLOOR a step per 16 digits of exponent gap", () => {
      const schema = single(formula("f"));
      const steps = (expr: string) => unitsFor(schema, expr, { r: { db: "db" } }).units.exponentStep;
      expect(steps("MOD(10;7)")).toBe(0);
      expect(steps("MOD(1E300;3E-300)")).toBe(37);
      expect(steps("CEILING(1E-300;1E300)")).toBe(37);
      expect(steps("MOD(1E31;1E15)")).toBe(1);
      expect(steps("MOD(1E30;1E15)")).toBe(0);
    });
    it("evaluates every corpus formula to its hand-derived result", () => {
      expect(pending).toEqual([]);
      expect(checkCorpus(corpusFile, pending, (text, context) => runCorpusFormula(context, text))).toEqual([]);
    });

    it("reads stored values by type, at the text boundary", () => {
      const schema = single(
        text("t"),
        number("n"),
        { ...base, id: id("c"), name: "c", type: "checkbox" },
        { ...base, id: id("d"), name: "d", type: "date" },
        { ...base, id: id("s"), name: "s", type: "select", options: [{ id: "o1", name: "One" }] },
        { ...base, id: id("m"), name: "m", type: "multiSelect", options: [{ id: "a", name: "A" }, { id: "b", name: "B" }] },
        { ...base, id: id("p"), name: "p", type: "person" },
        formula("f"),
      );
      const values = { [id("t")]: "é", [id("n")]: -0, [id("c")]: null, [id("d")]: "2024-01-02", [id("s")]: "gone", [id("m")]: ["b", "gone", "a"], [id("p")]: ["Ana"] };
      const probe = (expr: string) => at(run(schema, [definition(id("f"), expr)], { r: { db: "db", values } }), "r", id("f"));
      expect(probe(`[#${id("t")}]`)).toBe("é");
      expect(probe(`[#${id("n")}]`)).toBe(0);
      expect(probe(`[#${id("c")}]`)).toBe(false);
      expect(probe(`[#${id("d")}]`)).toStrictEqual({ t: "date", days: 19724 });
      expect(probe(`[#${id("s")}]`)).toStrictEqual(EMPTY);
      expect(probe(`[#${id("m")}]`)).toStrictEqual({ t: "list", items: ["B", "A"] });
      expect(probe(`[#${id("p")}]`)).toStrictEqual({ t: "list", items: ["Ana"] });
    });

    it("evaluates dependencies first, across a chain of formulas", () => {
      const schema = single(number("a"), formula("b"), formula("c"), formula("d"));
      const result = run(schema, [definition(id("b"), `[#${id("a")}]*2`), definition(id("c"), `[#${id("b")}]+1`), definition(id("d"), `[#${id("c")}]&"!"`)], { r: { db: "db", values: { [id("a")]: 5 } } });
      expect(at(result, "r", id("d"))).toBe("11!");
    });

    it("rolls up related rows and reads relation titles", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "tasks", titlePropertyId: id("name"), properties: [text("name"), number("hours")] },
          {
            id: "projects",
            titlePropertyId: id("title"),
            properties: [
              text("title"),
              { ...base, id: id("tasks"), name: "tasks", type: "relation", targetDatabaseId: "tasks" },
              { ...base, id: id("total"), name: "total", type: "rollup", relationPropertyId: id("tasks"), targetPropertyId: id("hours"), aggregate: "sum" },
              { ...base, id: id("count"), name: "count", type: "rollup", relationPropertyId: id("tasks"), targetPropertyId: id("hours"), aggregate: "count" },
              formula("names"),
            ],
          },
        ],
      };
      const rows: Record<string, RowData> = {
        t1: { db: "tasks", values: { [id("name")]: "Write", [id("hours")]: 1.5 } },
        t2: { db: "tasks", values: { [id("name")]: "Test", [id("hours")]: 2.25 } },
        t3: { db: "tasks", values: { [id("name")]: "", [id("hours")]: null } },
        p1: { db: "projects", values: { [id("title")]: "Formula" }, edges: { [id("tasks")]: ["t2", "t1", "t3"] } },
      };
      const result = run(schema, [definition(id("names"), `[#${id("tasks")}]`)], rows);
      expect(at(result, "p1", id("total"))).toBe(3.75);
      expect(at(result, "p1", id("count"))).toBe(3);
      expect(at(result, "p1", id("names"))).toStrictEqual({ t: "list", items: ["Test", "Write"] });
    });

    it("reports each cell's fuel, the same on every run", () => {
      const schema = single(number("a"), formula("b"));
      const once = () => run(schema, [definition(id("b"), `SUM([#${id("a")}];1;2)*LEN("abc")`)], { r: { db: "db", values: { [id("a")]: 1 } } }).cells.get(cellKey("r", id("b")));
      const first = once();
      expect(first).toMatchObject({ kind: "value", value: 12 });
      expect((first as { fuel: number }).fuel).toBeGreaterThan(0);
      expect(once()).toStrictEqual(first);
    });

    it("computes the pinned workload, the same values and fuel the browser engines must reach", () => {
      expect(evaluatorWorkload()).toEqual({ hash: workload.hash, passes: workload.passes, cells: workload.cells });
    });

    it("hashes text with FNV-1a, chaining from a given hash", () => {
      expect(fnv("")).toBe(2166136261);
      expect(fnv("a")).toBe(0xe40c292c);
      expect(fnv("b", fnv("a"))).toBe(fnv("ab"));
    });

    it("treats a rollup of a date-producing formula as date-typed, and of anything else as not", () => {
      const due: Property = { ...base, id: id("due"), name: "due", type: "date" };
      const link: Property = { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "db" };
      const dueMax: Property = { ...base, id: id("duemax"), name: "duemax", type: "rollup", relationPropertyId: link.id, targetPropertyId: due.id, aggregate: "max" };
      const d = `[#${due.id}]`;
      const dated = [`${d}+1`, `1+${d}`, `(+${d})`, `${d}-1`, `IF(TRUE;${d};DATE(2024;1;1))`, `CHOOSE(1;TODAY();NOW())`, `IFERROR(${d};${d})`, `MIN(${d};${d})`, `[#${dueMax.id}]`, "EDATE(DATE(2024;1;31);1)"];
      const undated = [`${d}-${d}`, `${d}+${d}`, `-${d}`, `IF(TRUE;${d})`, `IF(TRUE;${d};1)`, `SUM(${d})`, '"text"', "", `1-${d}`];
      const properties: Property[] = [text("title"), due, link, dueMax];
      const definitions: FormulaDefinition[] = [];
      const expected: [string, string, Value][] = [];
      [...dated.map((s) => [s, true] as const), ...undated.map((s) => [s, false] as const)].forEach(([expr, isDate], i) => {
        const f = formula(`f${i}`);
        for (const aggregate of ["max", "showAll", "sum"] as const) {
          const r: Property = { ...base, id: id(`r${i}${aggregate}`), name: `r${i}${aggregate}`, type: "rollup", relationPropertyId: link.id, targetPropertyId: f.id, aggregate };
          properties.push(r);
          expected.push([expr, r.id, isDate && aggregate !== "sum" ? DATE_EMPTY : aggregate === "sum" ? 0 : EMPTY]);
        }
        properties.push(f);
        definitions.push(definition(f.id, expr));
      });
      const result = run(single(...properties), definitions, { r: { db: "db" } });
      for (const [expr, rollupId, value] of expected) expect([expr, at(result, "r", rollupId)]).toStrictEqual([expr, value]);
    });

    it("charges more fuel for wider exponent gaps, fractional powers and transcendental functions", () => {
      const schema = single(formula("f"));
      const fuel = (expr: string) => {
        const cell = run(schema, [definition(id("f"), expr)], { r: { db: "db" } }).cells.get(cellKey("r", id("f")))!;
        expect(cell.kind, expr).toBe("value");
        return (cell as { fuel: number }).fuel;
      };
      expect(fuel("MOD(1E300;7)")).toBeGreaterThan(fuel("MOD(10;7)"));
      expect(fuel("MOD(0;7)")).toBe(fuel("MOD(10;7)"));
      expect(fuel("POWER(2;0.5)")).toBeGreaterThan(fuel("POWER(2;3)"));
      expect(fuel("2^0.5")).toBeGreaterThan(fuel("2^3"));
      expect(fuel("2^1000")).toBeGreaterThan(fuel("2^3"));
      expect(fuel("EXP(1)")).toBeGreaterThan(fuel("ABS(1)"));
      expect(fuel("0.5+0.25")).toBeGreaterThan(fuel("1+2"));
      expect(fuel(`LEN("${"a".repeat(40)}")`)).toBeGreaterThan(fuel('LEN("a")'));
      expect(fuel(`LEN("${"a".repeat(16)}")`)).toBe(fuel('LEN("a")'));
      expect(fuel('REPT("a";4000)')).toBeGreaterThanOrEqual(fuel('REPT("a";4)') + 4000 / 16 - 1);
      expect(fuel("SUM(1;2;3)")).toBeGreaterThan(fuel("SUM(1)"));
      // TODAY reads the zone's offset for the clock; NOW doesn't.
      expect(fuel("TODAY()") - fuel("NOW()")).toBe(FUEL_V1.costs.zoneLookup);
    });

    it("spreads a small pass budget over several passes and ends where one large pass does", () => {
      const schema = single(number("a"), formula("b"), formula("c"));
      const definitions = [definition(id("b"), `[#${id("a")}]*2`), definition(id("c"), `[#${id("b")}]+1`)];
      const rows: Record<string, RowData> = {};
      for (let i = 0; i < 8; i++) rows[`r${i}`] = { db: "db", values: { [id("a")]: i } };
      const small = { passFuel: 20 };
      let result = run(schema, definitions, rows, { budgets: small });
      let passes = 1;
      while ([...result.cells.values()].some((cell) => cell.kind === "calculating")) {
        result = run(schema, definitions, rows, { budgets: small, previous: result.state, dirty: [] });
        passes++;
        expect(passes).toBeLessThan(20);
      }
      expect(passes).toBeGreaterThan(1);
      const full = run(schema, definitions, rows);
      expect([...result.cells.entries()].sort()).toEqual([...full.cells.entries()].sort());
    });

    it("recomputes a property whose definition revision changed, and reuses the rest", () => {
      const schema = single(number("a"), formula("b"), formula("c"));
      const rows = { r: { db: "db", values: { [id("a")]: 3 } } };
      const first = run(schema, [definition(id("b"), `[#${id("a")}]*2`), definition(id("c"), "7")], rows);
      const second = run(schema, [definition(id("b"), `[#${id("a")}]*3`, { rev: 1 }), definition(id("c"), "7")], rows, { previous: first.state });
      expect(at(second, "r", id("b"))).toBe(9);
      expect(second.cells.get(cellKey("r", id("c")))).toBe(first.cells.get(cellKey("r", id("c"))));
    });

    it("charges stored reads and comparisons by size, so large values can't be read for free", () => {
      const schema = single(text("t"), { ...base, id: id("m"), name: "m", type: "multiSelect", options: Array.from({ length: 2000 }, (_, i) => ({ id: `o${i}`, name: `Option ${i}` })) }, { ...base, id: id("p"), name: "p", type: "person" }, formula("f"));
      const unitsOf = (expr: string, values: Record<string, StoredValue>) => {
        const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
        run(schema, [definition(id("f"), expr)], { r: { db: "db", values } }, { units });
        return units.get(cellKey("r", id("f")))!;
      };
      const t = `[#${id("t")}]`;
      const m = `[#${id("m")}]`;
      const p = `[#${id("p")}]`;
      const ids = Array.from({ length: 2000 }, (_, i) => `o${i}`);
      const idText = Math.ceil(ids.join("").length / 16);
      expect(unitsOf(t, { [id("t")]: "a".repeat(16_000) })).toMatchObject({ textPer16CodePoints: 1000, listItem: 0 });
      // Each stored id is an item, and its text with a separator is paid too.
      expect(unitsOf(m, { [id("m")]: ids }).listItem).toBe(2000);
      expect(unitsOf(m, { [id("m")]: ids }).textPer16CodePoints).toBeGreaterThanOrEqual(idText);
      expect(unitsOf(p, { [id("p")]: ["x".repeat(1600)] })).toMatchObject({ listItem: 1, textPer16CodePoints: 100 });
      // Two reads of 2,000 items, then the comparison walks both Lists again.
      expect(unitsOf(`${m}=${m}`, { [id("m")]: ids })).toMatchObject({ listItem: 8000, comparison: 1 });
      expect(unitsOf(`DB.HAS(${m};"Option 5")`, { [id("m")]: ids }).listItem).toBe(4000);
      expect(unitsOf("1=1", {})).toMatchObject({ comparison: 1, arithmetic: 0, textPer16CodePoints: 0 });
      expect(unitsOf(`"${"a".repeat(160)}"="b"`, {}).textPer16CodePoints - unitsOf('"a"="b"', {}).textPer16CodePoints).toBe(10);
    });

    it("an incremental pass equals a full pass after random edits", () => {
      const next = rng(71);
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("label"), properties: [text("label"), number("qty"), formula("double"), formula("clock")] },
          {
            id: "orders",
            titlePropertyId: id("code"),
            properties: [
              text("code"),
              { ...base, id: id("items"), name: "items", type: "relation", targetDatabaseId: "items" },
              { ...base, id: id("sum"), name: "sum", type: "rollup", relationPropertyId: id("items"), targetPropertyId: id("double"), aggregate: "sum" },
              formula("summary"),
            ],
          },
        ],
      };
      let definitions = [
        definition(id("double"), `[#${id("qty")}]*2`),
        definition(id("clock"), `IF([#${id("qty")}]>5;TODAY();"")`),
        definition(id("summary"), `[#${id("code")}]&": "&[#${id("sum")}]&" "&[#${id("items")}]`),
      ];
      const rows: Record<string, RowData> = {};
      for (let i = 0; i < 12; i++) rows[`i${i}`] = { db: "items", values: { [id("label")]: `L${i}`, [id("qty")]: i } };
      for (let i = 0; i < 6; i++) rows[`o${i}`] = { db: "orders", values: { [id("code")]: `C${i}` }, edges: { [id("items")]: [`i${i}`, `i${i + 3}`] } };
      let clock = Date.UTC(2026, 0, 1);
      let state = run(schema, definitions, rows, { clock: { nowUtcMs: clock } }).state;
      for (let round = 0; round < 40; round++) {
        const dirty: { rowId: string; propertyId: string }[] = [];
        const change = next(6);
        if (change === 0) {
          const row = `i${next(12)}`;
          rows[row]!.values![id("qty")] = next(10);
          dirty.push({ rowId: row, propertyId: id("qty") });
        } else if (change === 1) {
          const row = `i${next(12)}`;
          rows[row]!.values![id("label")] = `X${round}`;
          dirty.push({ rowId: row, propertyId: id("label") });
        } else if (change === 2) {
          const row = `o${next(6)}`;
          rows[row]!.edges![id("items")] = [`i${next(12)}`];
          dirty.push({ rowId: row, propertyId: id("items") });
        } else if (change === 3) {
          clock += 86_400_000;
        } else {
          // Change a definition: new source, disabled, a newer language version, removed, or a cycle.
          const target = [id("double"), id("clock"), id("summary")][next(3)]!;
          const current = definitions.find((d) => d.propertyId === target);
          const rev = round + 1;
          const others = definitions.filter((d) => d.propertyId !== target);
          const replacements: (FormulaDefinition | null)[] = [
            definition(target, target === id("double") ? `[#${id("qty")}]*3` : `"v${round}"`, { rev }),
            current === undefined ? null : { ...current, disabled: !current.disabled, rev },
            current === undefined ? null : { ...current, languageVersion: current.languageVersion === 1 ? 2 : 1, rev },
            null,
            target === id("double") ? definition(target, `[#${id("double")}]+1`, { rev }) : definition(target, `[#${id("sum")}]&""`, { rev }),
          ];
          const replacement = replacements[next(replacements.length)]!;
          definitions = replacement === null ? others : [...others, replacement];
        }
        const incremental = run(schema, definitions, rows, { clock: { nowUtcMs: clock }, previous: state, dirty });
        const full = run(schema, definitions, rows, { clock: { nowUtcMs: clock } });
        expect([...incremental.cells.entries()].sort()).toEqual([...full.cells.entries()].sort());
        state = incremental.state;
      }
    });
  });

  describe("negative", () => {
    it("rejects bad budgets, and any cellFuel given to the public evaluate", () => {
      const schema = single(formula("f"));
      const input: EvaluateInput = { schema, definitions: new Map(), rows: source({}), readSet: { hash: "h" }, principal: "member", clock: { nowUtcMs: 0 }, zone: UTC, maxLanguageVersion: 1 };
      for (const passFuel of [0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => evaluate({ ...input, budgets: { passFuel } }), String(passFuel)).toThrow(RangeError);
      expect(() => evaluate({ ...input, budgets: { cellFuel: FUEL_V1.cellFuel } as { passFuel?: number } })).toThrow(RangeError);
      for (const cellFuel of [0, -1, 1.5, Number.NaN, Infinity]) expect(() => evaluateInternal(input, { cellFuel }), String(cellFuel)).toThrow(RangeError);
      for (const budgets of [null, [], 5, "x"]) expect(() => evaluate({ ...input, budgets: budgets as unknown as { passFuel?: number } }), JSON.stringify(budgets)).toThrow(RangeError);
      expect(() => evaluate({ ...input, budgets: { passFuel: null as unknown as number } })).toThrow(RangeError);
    });

    it("rejects a zone breaking the zone rules before evaluating anything", () => {
      const schema = single(formula("f"));
      const zone = (z: Partial<ZoneData>) => run(schema, [definition(id("f"), "1")], { r: { db: "db" } }, { zone: { ...UTC, ...z } });
      expect(() => zone({ initialOffsetSec: 18 * 3600 + 1 })).toThrow(RangeError);
      expect(() => zone({ transitions: [{ atUtcMs: 0, offsetSec: 0 }, { atUtcMs: 3_599_999, offsetSec: 3600 }] })).toThrow(RangeError);
    });

    it("an oversized stored date string is an Error, charged before it is decoded", () => {
      const schema = single({ ...base, id: id("d"), name: "d", type: "date" }, formula("f"));
      const { units, value } = unitsFor(schema, `[#${id("d")}]`, { r: { db: "db", values: { [id("d")]: `2024-01-02${"x".repeat(1600)}` } } });
      expect(value).toStrictEqual(errorValue("#VALUE!"));
      expect(units.textPer16CodePoints).toBe(Math.ceil(1610 / 16));
    });

    it("the returned maps are read-only to the type checker", () => {
      // Enforced by `pnpm typecheck`, not at run time: each line fails to compile if the map type allows writes.
      const result = run(single(formula("f")), [definition(id("f"), "1")], { r: { db: "db" } });
      // @ts-expect-error: cells is a ReadonlyMap.
      void result.cells.set;
      // @ts-expect-error: the state's cells are a ReadonlyMap too.
      void result.state.cells.delete;
      expect(result.cells.size).toBe(1);
    });
    it("the corpus runner refuses a formula it can't store, rather than evaluating something else", () => {
      expect(() => runCorpusFormula(corpusFile.context, "[No such property]+1")).toThrow();
      expect(() => runCorpusFormula(corpusFile.context, "1+")).toThrow();
    });

    it("turns a stored value of the wrong JSON shape into #VALUE!, never a guess", () => {
      const schema = single(
        text("t"),
        number("n"),
        { ...base, id: id("d"), name: "d", type: "date" },
        { ...base, id: id("m"), name: "m", type: "multiSelect", options: [] },
        { ...base, id: id("p"), name: "p", type: "person" },
        formula("f"),
      );
      const cases: [string, StoredValue, Value][] = [
        [id("t"), 5, errorValue("#VALUE!")],
        [id("n"), "5", errorValue("#VALUE!")],
        [id("n"), Number.POSITIVE_INFINITY, errorValue("#VALUE!")],
        [id("n"), Number.NaN, errorValue("#VALUE!")],
        [id("d"), "2024-02-30", errorValue("#VALUE!")],
        [id("d"), "2024-01-02 10:00", errorValue("#VALUE!")],
        [id("d"), 19724, errorValue("#VALUE!")],
        [id("m"), "a", errorValue("#VALUE!")],
        [id("p"), "Ana", errorValue("#VALUE!")],
        [id("p"), ["Ana", 5] as unknown as StoredValue, errorValue("#VALUE!")],
      ];
      for (const [propertyId, raw, value] of cases) {
        const result = run(schema, [definition(id("f"), `[#${propertyId}]`)], { r: { db: "db", values: { [propertyId]: raw } } });
        expect([propertyId, raw, at(result, "r", id("f"))]).toStrictEqual([propertyId, raw, value]);
      }
    });

    it("gives #NAME? for a stored reference by name, which only an unconverted source can hold", () => {
      const schema = single(text("title"), formula("f"));
      expect(at(run(schema, [definition(id("f"), "[title]")], { r: { db: "db" } }), "r", id("f"))).toStrictEqual(errorValue("#NAME?"));
    });

    it("passes an Error in a related row's title to the reader", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "tasks", titlePropertyId: id("label"), properties: [formula("label")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "tasks" }, formula("f")] },
        ],
      };
      const rows = { t: { db: "tasks" }, r: { db: "db", edges: { [id("link")]: ["t"] } } };
      const result = run(schema, [definition(id("label"), "1/0"), definition(id("f"), `[#${id("link")}]`)], rows);
      expect(at(result, "r", id("f"))).toStrictEqual(errorValue("#DIV/0!"));
    });

    it("marks a cycle on every member, and only an outside IFERROR can catch it", () => {
      const schema = single(formula("a"), formula("b"), formula("c"), formula("d"));
      const result = run(
        schema,
        [definition(id("a"), `IFERROR([#${id("b")}];0)`), definition(id("b"), `[#${id("a")}]+1`), definition(id("c"), `IFERROR([#${id("a")}];"caught")`), definition(id("d"), `[#${id("d")}]`)],
        { r: { db: "db" } },
      );
      expect(at(result, "r", id("a"))).toStrictEqual(errorValue("#REF!", "cycle"));
      expect(at(result, "r", id("b"))).toStrictEqual(errorValue("#REF!", "cycle"));
      expect(at(result, "r", id("c"))).toBe("caught");
      expect(at(result, "r", id("d"))).toStrictEqual(errorValue("#REF!", "cycle"));
    });

    it("stops a chain deeper than 64, and everything depending on it", () => {
      const properties = Array.from({ length: 66 }, (_, i) => formula(`chain${String(i).padStart(3, "0")}`));
      const definitions = properties.map((p, i) => definition(p.id, i === 0 ? "1" : `[#${properties[i - 1]!.id}]+1`));
      const result = run(single(...properties), definitions, { r: { db: "db" } });
      expect(at(result, "r", properties[63]!.id)).toBe(64);
      expect(at(result, "r", properties[64]!.id)).toStrictEqual(errorValue("#REF!", "depth"));
      expect(at(result, "r", properties[65]!.id)).toStrictEqual(errorValue("#REF!", "depth"));
    });

    it("reports deleted references, broken source, disabled formulas and broken rollups", () => {
      const deleted: Property = { ...number("gone"), deletedAt: "2026-11-01T00:00:00.000Z" };
      const schema = single(
        text("title"),
        deleted,
        formula("refers"),
        formula("broken"),
        formula("off"),
        { ...base, id: id("roll"), name: "roll", type: "rollup", relationPropertyId: id("nothing"), targetPropertyId: id("title"), aggregate: "sum" },
      );
      const result = run(schema, [definition(id("refers"), `[#${id("gone")}]+1`), definition(id("broken"), "SUM(("), definition(id("off"), "1", { disabled: true })], { r: { db: "db" } });
      expect(at(result, "r", id("refers"))).toStrictEqual(errorValue("#REF!", "deleted"));
      expect(at(result, "r", id("broken"))).toStrictEqual(errorValue("#NAME?"));
      expect(at(result, "r", id("off"))).toStrictEqual(errorValue("#N/A", "disabled"));
      expect(at(result, "r", id("roll"))).toStrictEqual(errorValue("#REF!", "deleted"));
    });

    it("aborts a cell that runs out of fuel, and its dependents read an ordinary Error", () => {
      const schema = single(formula("heavy"), formula("reader"));
      const result = run(schema, [definition(id("heavy"), 'IFERROR(LEN(REPT("a";30000)&REPT("b";2000));0)'), definition(id("reader"), `IFERROR([#${id("heavy")}];"read")`)], { r: { db: "db" } }, { cellFuel: 1000 });
      const heavy = result.cells.get(cellKey("r", id("heavy")))!;
      expect(heavy).toMatchObject({ kind: "error", error: "#NUM!", reason: "fuel" });
      expect((heavy as { fuel: number }).fuel).toBeGreaterThan(1000);
      expect(at(result, "r", id("reader"))).toBe("read");
    });

    it("leaves later cells calculating once the pass budget is spent", () => {
      const schema = single(formula("a"), formula("b"));
      const rows = { r1: { db: "db" }, r2: { db: "db" } };
      const result = run(schema, [definition(id("a"), "1+1"), definition(id("b"), "2+2")], rows, { budgets: { passFuel: 1 } });
      expect(at(result, "r1", id("a"))).toBe(2);
      expect(at(result, "r2", id("a"))).toBe("calculating");
      expect(at(result, "r1", id("b"))).toBe("calculating");
    });

    it("gates row-only guests, and refuses database guests without the server's graph status (guests.test.ts)", () => {
      const schema = single(number("a"), formula("b"));
      const guest = run(schema, [definition(id("b"), "1")], { r: { db: "db" } }, { principal: "rowOnlyGuest" });
      expect(at(guest, "r", id("b"))).toBe("notAvailable");
      expect(() => run(schema, [definition(id("b"), "1")], { r: { db: "db" } }, { principal: "databaseGuest" })).toThrow(RangeError);
      expect(at(run(schema, [definition(id("b"), "1")], { r: { db: "db" } }, { principal: "databaseGuest", graphStatus: new Map() }), "r", id("b"))).toBe(1);
    });

    it("marks a newer formula as needing an update, and a reader takes that state", () => {
      const schema = single(formula("newer"), formula("reader"), formula("skips"));
      const result = run(schema, [definition(id("newer"), "1", { languageVersion: 2 }), definition(id("reader"), `[#${id("newer")}]+1`), definition(id("skips"), `IF(FALSE;[#${id("newer")}];"ok")`)], { r: { db: "db" } });
      expect(at(result, "r", id("newer"))).toBe("updateRequired");
      expect(at(result, "r", id("reader"))).toBe("updateRequired");
      expect(at(result, "r", id("skips"))).toBe("ok");
    });

    it("a missing definition is calculating, never Empty, and so is its reader", () => {
      const schema = single(formula("pending"), formula("reader"));
      const result = run(schema, [definition(id("reader"), `[#${id("pending")}]`)], { r: { db: "db" } });
      expect(at(result, "r", id("pending"))).toBe("calculating");
      expect(at(result, "r", id("reader"))).toBe("calculating");
    });
  });

  describe("edge cases", () => {
    it("writes static states even after both budgets are spent, and leaves other cells calculating", () => {
      const schema = single(formula("a"), formula("b"), formula("c"));
      const rows = { r1: { db: "db" }, r2: { db: "db" } };
      const result = run(schema, [definition(id("a"), "1+1"), definition(id("b"), "1", { disabled: true }), definition(id("c"), `[#${id("c")}]`)], rows, { budgets: { passFuel: 1 } });
      expect(at(result, "r1", id("a"))).toBe(2);
      expect(at(result, "r2", id("a"))).toBe("calculating");
      for (const row of ["r1", "r2"]) {
        expect(at(result, row, id("b"))).toStrictEqual(errorValue("#N/A", "disabled"));
        expect(at(result, row, id("c"))).toStrictEqual(errorValue("#REF!", "cycle"));
      }
    });

    it("adds at most cellFuel to the pass from an aborted cell, so the next cell still runs", () => {
      const schema = single(formula("a"), formula("b"));
      const rows = { r: { db: "db" } };
      const defs = [definition(id("a"), 'LEN(REPT("a";30000))'), definition(id("b"), "1+1")];
      // The abort reports about 1,900 fuel, but the pass gains only the 500 the cell could spend.
      const result = run(schema, defs, rows, { cellFuel: 500, budgets: { passFuel: 501 } });
      expect(result.cells.get(cellKey("r", id("a")))).toMatchObject({ kind: "error", reason: "fuel" });
      expect((result.cells.get(cellKey("r", id("a"))) as { fuel: number }).fuel).toBeGreaterThan(501);
      expect(at(result, "r", id("b"))).toBe(2);
      // Exactly at the budget, the next cell waits.
      expect(at(run(schema, defs, rows, { cellFuel: 500, budgets: { passFuel: 500 } }), "r", id("b"))).toBe("calculating");
    });

    it("a cell totalling exactly cellFuel completes, and one more unit aborts it", () => {
      const schema = single(formula("f"));
      const { cell } = unitsFor(schema, "1+1", { r: { db: "db" } });
      const exact = (cell as { fuel: number }).fuel;
      expect(at(run(schema, [definition(id("f"), "1+1")], { r: { db: "db" } }, { cellFuel: exact }), "r", id("f"))).toBe(2);
      expect(at(run(schema, [definition(id("f"), "1+1")], { r: { db: "db" } }, { cellFuel: exact - 1 }), "r", id("f"))).toStrictEqual(errorValue("#NUM!", "fuel"));
      expect(at(run(schema, [definition(id("f"), "1")], { r: { db: "db" } }, { cellFuel: FUEL_V1.costs.cell - 1 }), "r", id("f"))).toStrictEqual(errorValue("#NUM!", "fuel"));
    });

    it("when the check budget runs out, later cells wait without a check, and the next pass recomputes them", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("label"), properties: [text("label")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "items" }, formula("f"), formula("plain")] },
        ],
      };
      const rows: Record<string, RowData> = {};
      for (let i = 0; i < 4; i++) rows[`i${i}`] = { db: "items", values: { [id("label")]: `L${i}` } };
      for (let r = 0; r < 6; r++) rows[`r${r}`] = { db: "db", values: { [id("name")]: `N${r}` }, edges: { [id("link")]: ["i0", "i1", "i2", "i3"] } };
      const defs = [definition(id("f"), `[#${id("link")}]`), definition(id("plain"), `[#${id("name")}]&"!"`)];
      const first = run(schema, defs, rows);
      // Nothing changed, but each row's check visits 4 edges, and the check budget pays for 3 rows' checks.
      const cut = run(schema, defs, rows, { checkEdges: 12, previous: first.state, dirty: [] });
      const waiting = (result: EvaluationResult) => ["r0", "r1", "r2", "r3", "r4", "r5"].filter((row) => at(result, row, id("f")) === "calculating");
      expect(waiting(cut)).toEqual(["r3", "r4", "r5"]);
      // A formula reading no relation checks without visiting edges, so it is still reused after the budget is spent.
      for (const row of ["r3", "r4", "r5"]) expect(cut.cells.get(cellKey(row, id("plain")))).toBe(first.cells.get(cellKey(row, id("plain"))));
      // The next pass recomputes a waiting cell without checking it, so it makes progress however small the budget.
      const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
      const next = run(schema, defs, rows, { checkEdges: 12, previous: cut.state, dirty: [], units });
      expect([...units.keys()].sort()).toEqual(["r3", "r4", "r5"].map((row) => cellKey(row, id("f"))).sort());
      expect(waiting(next)).toEqual([]);
    });

    it("a small caller passFuel spreads work over passes and then settles, without checks flipping cells", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("label"), properties: [text("label")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "items" }, formula("f")] },
        ],
      };
      const rows: Record<string, RowData> = {};
      for (let i = 0; i < 10; i++) rows[`i${i}`] = { db: "items", values: { [id("label")]: `L${i}` } };
      for (let r = 0; r < 30; r++) rows[`r${String(r).padStart(2, "0")}`] = { db: "db", edges: { [id("link")]: Object.keys(rows).filter((key) => key.startsWith("i")) } };
      const defs = [definition(id("f"), `[#${id("link")}]`)];
      const budgets = { passFuel: 250 };
      const calculating = (result: EvaluationResult) => [...result.cells.values()].filter((cell) => cell.kind === "calculating").length;
      let result = run(schema, defs, rows, { budgets });
      const counts = [calculating(result)];
      for (let pass = 0; pass < 12; pass++) {
        result = run(schema, defs, rows, { budgets, previous: result.state, dirty: [] });
        counts.push(calculating(result));
      }
      expect(counts[0]).toBeGreaterThan(0);
      // Once every cell is computed, it stays computed: no pass turns a clean cell back into calculating.
      const settled = counts.indexOf(0);
      expect(settled).toBeGreaterThan(0);
      expect(counts.slice(settled)).toEqual(counts.slice(settled).map(() => 0));
    });

    it("with a check budget that covers the table, clean cells are reused on every pass and none waits", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("label"), properties: [text("label")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "items" }, formula("f")] },
        ],
      };
      const rows: Record<string, RowData> = {};
      for (let i = 0; i < 1100; i++) rows[`i${i}`] = { db: "items", values: { [id("label")]: `L${i}` } };
      for (let r = 0; r < 6; r++) rows[`r${r}`] = { db: "db", edges: { [id("link")]: Object.keys(rows).filter((key) => key.startsWith("i")) } };
      const defs = [definition(id("f"), `LEN([#${id("link")}])+LEN([#${id("link")}])`)];
      let state = run(schema, defs, rows).state;
      for (let pass = 0; pass < 3; pass++) {
        const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
        const next = run(schema, defs, rows, { previous: state, dirty: [], units });
        // Wide relations, read twice in one formula, are still reused when nothing changed.
        expect(units.size).toBe(0);
        expect([...next.cells.values()].some((cell) => cell.kind === "calculating")).toBe(false);
        state = next.state;
      }
    });

    it("normalizes a long literal once per pass, not once per row", () => {
      const schema = single(text("t"), formula("f"));
      const literal = `"${String.fromCodePoint(0x65, 0x301).repeat(1000)}"`;
      const rows = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`r${i}`, { db: "db" }]));
      const workFor = (count: number) => {
        resetWork();
        run(schema, [definition(id("f"), `ISTEXT(${literal})`)], rows(count));
        return WORK.textCodePoints;
      };
      expect(workFor(50)).toBe(workFor(1));
    });

    it("DB.HAS folds the text it looks for once, however long the List", () => {
      const schema = single({ ...base, id: id("m"), name: "m", type: "multiSelect", options: Array.from({ length: 500 }, (_, i) => ({ id: `o${i}`, name: `Name ${i}` })) }, formula("f"));
      const needle = "x".repeat(4000);
      const values = (count: number) => ({ r: { db: "db", values: { [id("m")]: Array.from({ length: count }, (_, i) => `o${i}`) } } });
      const workFor = (count: number) => {
        resetWork();
        run(schema, [definition(id("f"), `DB.HAS([#${id("m")}];"${needle}")`)], values(count));
        return WORK.textCodePoints;
      };
      // Each extra item folds only its own short name, never the 4,000-character needle again.
      expect(workFor(500) - workFor(250)).toBeLessThan(250 * 40);
      expect(at(run(schema, [definition(id("f"), `DB.HAS([#${id("m")}];"name 7")`)], values(10)), "r", id("f"))).toBe(true);
    });
    it("a dependency entering or leaving a static state reaches its readers in an incremental pass", () => {
      const schema = single(formula("a"), formula("b"), formula("c"));
      const a = (source: string, extra: Partial<FormulaDefinition> = {}) => definition(id("a"), source, extra);
      const readers = [definition(id("b"), `[#${id("a")}]+1`), definition(id("c"), `IFERROR([#${id("b")}];"caught")`)];
      const rows = { r: { db: "db" } };
      const steps: FormulaDefinition[][] = [
        [a("1"), ...readers],
        [a("1", { disabled: true, rev: 1 }), ...readers],
        [a("1", { rev: 2 }), ...readers],
        [...readers],
        [a("2", { rev: 3 }), ...readers],
        [a("1", { languageVersion: 2, rev: 4 }), ...readers],
        [a("5", { rev: 5 }), ...readers],
        [a(`[#${id("b")}]`, { rev: 6 }), ...readers],
        [a("7", { rev: 7 }), ...readers],
        [a("DATE(2024;1;1)", { rev: 8 }), ...readers],
      ];
      let state = run(schema, steps[0]!, rows).state;
      const seen = new Set<string>();
      for (const definitions of steps.slice(1)) {
        const incremental = run(schema, definitions, rows, { previous: state, dirty: [] });
        const full = run(schema, definitions, rows);
        expect([...incremental.cells.entries()].sort()).toEqual([...full.cells.entries()].sort());
        seen.add(JSON.stringify(at(full, "r", id("b"))));
        state = incremental.state;
      }
      // The steps really pass through each state: disabled, calculating, updateRequired, cycle and plain values.
      expect(seen).toEqual(new Set([JSON.stringify(errorValue("#N/A", "disabled")), '"calculating"', '"updateRequired"', JSON.stringify(errorValue("#REF!", "cycle")), "2", "3", "6", "8", JSON.stringify({ t: "date", days: 19724 })]));
    });

    it("reads boundary stored values: empty url, odd checkbox, a datetime, empty selections", () => {
      const schema = single(
        { ...base, id: id("u"), name: "u", type: "url" },
        { ...base, id: id("c"), name: "c", type: "checkbox" },
        { ...base, id: id("d"), name: "d", type: "date" },
        { ...base, id: id("s"), name: "s", type: "select", options: [] },
        { ...base, id: id("m"), name: "m", type: "multiSelect", options: [{ id: "a", name: "A" }] },
        { ...base, id: id("p"), name: "p", type: "person" },
        number("n"),
        formula("f"),
      );
      const cases: [string, StoredValue, Value][] = [
        [id("u"), "", EMPTY],
        [id("u"), "https://example.test", "https://example.test"],
        [id("c"), "yes", false],
        [id("c"), true, true],
        [id("d"), "2024-01-02T03:04:05.678Z", { t: "datetime", ms: Date.UTC(2024, 0, 2, 3, 4, 5, 678) }],
        [id("s"), null, EMPTY],
        [id("m"), null, EMPTY],
        [id("m"), [], EMPTY],
        [id("m"), ["gone"], EMPTY],
        [id("p"), null, EMPTY],
        [id("p"), [], EMPTY],
        [id("n"), null, EMPTY],
        [id("n"), Number.MAX_VALUE, Number.MAX_VALUE],
      ];
      for (const [propertyId, raw, value] of cases) {
        const result = run(schema, [definition(id("f"), `[#${propertyId}]`)], { r: { db: "db", values: { [propertyId]: raw } } });
        expect([propertyId, raw, at(result, "r", id("f"))]).toStrictEqual([propertyId, raw, value]);
      }
    });

    it("a relation to a database with no title reads as Empty, and an empty title is dropped", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "tasks", titlePropertyId: id("label"), properties: [text("label")] },
          {
            id: "db",
            titlePropertyId: id("name"),
            properties: [
              text("name"),
              { ...base, id: id("nowhere"), name: "nowhere", type: "relation", targetDatabaseId: "missing" },
              { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "tasks" },
              formula("a"),
              formula("b"),
            ],
          },
        ],
      };
      const rows = { t1: { db: "tasks", values: { [id("label")]: "" } }, t2: { db: "tasks", values: { [id("label")]: "Two" } }, r: { db: "db", edges: { [id("nowhere")]: ["x"], [id("link")]: ["t1", "t2"] } } };
      const result = run(schema, [definition(id("a"), `[#${id("nowhere")}]`), definition(id("b"), `[#${id("link")}]`)], rows);
      expect(at(result, "r", id("a"))).toStrictEqual(EMPTY);
      expect(at(result, "r", id("b"))).toStrictEqual({ t: "list", items: ["Two"] });
    });

    it("counts a reference under unary plus and parentheses as reference-like in an aggregate", () => {
      const schema = single(text("t"), formula("f"));
      const probe = (expr: string) => at(run(schema, [definition(id("f"), expr)], { r: { db: "db", values: { [id("t")]: "a" } } }), "r", id("f"));
      expect(probe(`SUM(+([#${id("t")}]))`)).toBe(0);
      expect(probe(`SUM(([#${id("t")}]))`)).toBe(0);
      expect(probe(`SUM([#${id("t")}]&"")`)).toStrictEqual(errorValue("#VALUE!"));
      expect(probe("DB.HAS(1;1)")).toBe(true);
    });

    it("reuses everything when a previous pass is given with no dirty list and the clock is unchanged", () => {
      const schema = single(number("a"), formula("b"), formula("now"));
      const rows = { r: { db: "db", values: { [id("a")]: 1 } } };
      const defs = [definition(id("b"), `[#${id("a")}]`), definition(id("now"), "NOW()")];
      const first = run(schema, defs, rows);
      rows.r.values[id("a")] = 2;
      const reused = run(schema, defs, rows, { previous: first.state });
      expect(at(reused, "r", id("b"))).toBe(1);
      expect(reused.cells.get(cellKey("r", id("now")))).toBe(first.cells.get(cellKey("r", id("now"))));
    });

    it("an incremental pass follows relation titles that are formulas, through rollups of relations", () => {
      const next = rng(113);
      const schema: SchemaSnapshot = {
        databases: [
          { id: "people", titlePropertyId: id("pname"), properties: [text("pname")] },
          {
            id: "items",
            titlePropertyId: id("ititle"),
            properties: [text("ilabel"), formula("ititle"), { ...base, id: id("owner"), name: "owner", type: "relation", targetDatabaseId: "people" }],
          },
          {
            id: "orders",
            titlePropertyId: id("ocode"),
            properties: [
              text("ocode"),
              { ...base, id: id("oitems"), name: "oitems", type: "relation", targetDatabaseId: "items" },
              { ...base, id: id("owners"), name: "owners", type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("owner"), aggregate: "showAll" },
              formula("osummary"),
            ],
          },
        ],
      };
      const definitions = [definition(id("ititle"), `UPPER([#${id("ilabel")}])`), definition(id("osummary"), `[#${id("oitems")}]&" / "&[#${id("owners")}]`)];
      const rows: Record<string, RowData> = {};
      for (let i = 0; i < 4; i++) rows[`p${i}`] = { db: "people", values: { [id("pname")]: `person${i}` } };
      for (let i = 0; i < 8; i++) rows[`i${i}`] = { db: "items", values: { [id("ilabel")]: `item${i}` }, edges: { [id("owner")]: [`p${i % 4}`] } };
      for (let i = 0; i < 4; i++) rows[`o${i}`] = { db: "orders", values: { [id("ocode")]: `O${i}` }, edges: { [id("oitems")]: [`i${i}`, `i${i + 4}`] } };
      let state = run(schema, definitions, rows).state;
      for (let round = 0; round < 40; round++) {
        const dirty: { rowId: string; propertyId: string }[] = [];
        const change = next(4);
        if (change === 0) {
          const row = `p${next(4)}`;
          rows[row]!.values![id("pname")] = `renamed${round}`;
          dirty.push({ rowId: row, propertyId: id("pname") });
        } else if (change === 1) {
          const row = `i${next(8)}`;
          rows[row]!.values![id("ilabel")] = `label${round}`;
          dirty.push({ rowId: row, propertyId: id("ilabel") });
        } else if (change === 2) {
          const row = `i${next(8)}`;
          rows[row]!.edges![id("owner")] = [`p${next(4)}`];
          dirty.push({ rowId: row, propertyId: id("owner") });
        } else {
          const row = `o${next(4)}`;
          rows[row]!.edges![id("oitems")] = [`i${next(8)}`];
          dirty.push({ rowId: row, propertyId: id("oitems") });
        }
        const incremental = run(schema, definitions, rows, { previous: state, dirty });
        const full = run(schema, definitions, rows);
        expect([...incremental.cells.entries()].sort()).toEqual([...full.cells.entries()].sort());
        state = incremental.state;
      }
    });

    it("takes the highest-precedence state, whatever the read order", () => {
      const schema = single(formula("newer"), formula("pending"), formula("both"), formula("htob"));
      const newer = `[#${id("newer")}]`;
      const pending = `[#${id("pending")}]`;
      const result = run(schema, [definition(id("newer"), "1", { languageVersion: 2 }), definition(id("both"), `${pending}&${newer}`), definition(id("htob"), `${newer}&${pending}`)], { r: { db: "db" } });
      expect(at(result, "r", id("both"))).toBe("updateRequired");
      expect(at(result, "r", id("htob"))).toBe("updateRequired");
    });

    it("a relation reads every target, so a state behind an Error title still wins in either order", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "tasks", titlePropertyId: id("label"), properties: [formula("label"), number("kind")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "tasks" }, formula("f")] },
        ],
      };
      const label = definition(id("label"), `IF([#${id("kind")}]=1;1/0;[#${id("kind")}])`);
      const rows = (order: string[]) => ({ bad: { db: "tasks", values: { [id("kind")]: 1 } }, ok: { db: "tasks", values: { [id("kind")]: 2 } }, r: { db: "db", edges: { [id("link")]: order } } });
      const read = (order: string[], extra: Partial<FormulaDefinition> = {}) => at(run(schema, [{ ...label, ...extra }, definition(id("f"), `[#${id("link")}]`)], rows(order)), "r", id("f"));
      expect(read(["bad", "ok"])).toStrictEqual(errorValue("#DIV/0!"));
      expect(read(["ok", "bad"])).toStrictEqual(errorValue("#DIV/0!"));
      expect(read(["bad", "ok"], { languageVersion: 2 })).toBe("updateRequired");
    });

    it("a relation used as a title is not followed, so a self-related title can't recurse", () => {
      const schema: SchemaSnapshot = { databases: [{ id: "db", titlePropertyId: id("self"), properties: [{ ...base, id: id("self"), name: "self", type: "relation", targetDatabaseId: "db" }, formula("f")] }] };
      const result = run(schema, [definition(id("f"), `[#${id("self")}]`)], { r: { db: "db", edges: { [id("self")]: ["r"] } } });
      expect(at(result, "r", id("f"))).toStrictEqual(EMPTY);
    });

    it("a reference to another database's property reads as deleted and adds no dependency", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "other", titlePropertyId: id("x"), properties: [number("x"), formula("y")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), formula("f")] },
        ],
      };
      const result = run(schema, [definition(id("y"), `[#${id("f")}]`), definition(id("f"), `[#${id("x")}]+[#${id("y")}]`)], { o: { db: "other", values: { [id("x")]: 5 } }, r: { db: "db" } });
      expect(at(result, "r", id("f"))).toStrictEqual(errorValue("#REF!", "deleted"));
      expect(at(result, "o", id("y"))).toStrictEqual(errorValue("#REF!", "deleted"));
    });

    it("running out of fuel after reading a dependency's state keeps that state", () => {
      const schema = single(formula("newer"), formula("heavy"), formula("waiting"));
      const heavy = (dep: string) => `[#${id(dep)}]&LEN(REPT("a";30000))`;
      const budgets = { cellFuel: 500 };
      const result = run(schema, [definition(id("newer"), "1", { languageVersion: 2 }), definition(id("heavy"), heavy("newer"))], { r: { db: "db" } }, budgets);
      expect(at(result, "r", id("heavy"))).toBe("updateRequired");
      const calculating = run(schema, [definition(id("heavy"), heavy("waiting"))], { r: { db: "db" } }, budgets);
      expect(at(calculating, "r", id("heavy"))).toBe("calculating");
      const plain = run(schema, [definition(id("heavy"), 'LEN(REPT("a";30000))')], { r: { db: "db" } }, budgets);
      expect(at(plain, "r", id("heavy"))).toStrictEqual(errorValue("#NUM!", "fuel"));
    });

    it("a self relation alone isn't a cycle, but a rollup of itself is", () => {
      const schema = single(
        text("name"),
        { ...base, id: id("parent"), name: "parent", type: "relation", targetDatabaseId: "db" },
        { ...base, id: id("selfroll"), name: "selfroll", type: "rollup", relationPropertyId: id("parent"), targetPropertyId: id("selfroll"), aggregate: "sum" },
        formula("parents"),
      );
      const result = run(schema, [definition(id("parents"), `[#${id("parent")}]`)], { a: { db: "db", values: { [id("name")]: "A" } }, b: { db: "db", values: { [id("name")]: "B" }, edges: { [id("parent")]: ["a"] } } });
      expect(at(result, "b", id("parents"))).toStrictEqual({ t: "list", items: ["A"] });
      expect(at(result, "b", id("selfroll"))).toStrictEqual(errorValue("#REF!", "cycle"));
    });

    it("a date-targeted rollup with nothing to use is a date-tagged Empty", () => {
      const schema = single(
        { ...base, id: id("due"), name: "due", type: "date" },
        { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "db" },
        { ...base, id: id("latest"), name: "latest", type: "rollup", relationPropertyId: id("link"), targetPropertyId: id("due"), aggregate: "max" },
      );
      expect(at(run(schema, [], { r: { db: "db" } }), "r", id("latest"))).toStrictEqual(DATE_EMPTY);
    });

    it("a relation over the list limit is an Error, never truncated", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "many", titlePropertyId: id("label"), properties: [text("label")] },
          { id: "db", titlePropertyId: id("link"), properties: [{ ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "many" }, formula("all")] },
        ],
      };
      const rows: Record<string, RowData> = { r: { db: "db", edges: { [id("link")]: [] } } };
      for (let i = 0; i <= MAX_LIST_ITEMS; i++) {
        rows[`m${i}`] = { db: "many", values: { [id("label")]: `x${i}` } };
        rows.r!.edges![id("link")]!.push(`m${i}`);
      }
      expect(at(run(schema, [definition(id("all"), `[#${id("link")}]`)], rows), "r", id("all"))).toStrictEqual(errorValue("#VALUE!", "list-limit"));
    });

    it("sees only readable rows, so a restricted principal learns nothing about hidden ones", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "tasks", titlePropertyId: id("label"), properties: [text("name"), number("hours"), formula("label")] },
          {
            id: "projects",
            titlePropertyId: id("title"),
            properties: [
              text("title"),
              { ...base, id: id("tasks"), name: "tasks", type: "relation", targetDatabaseId: "tasks" },
              { ...base, id: id("count"), name: "count", type: "rollup", relationPropertyId: id("tasks"), targetPropertyId: id("hours"), aggregate: "count" },
              { ...base, id: id("labels"), name: "labels", type: "rollup", relationPropertyId: id("tasks"), targetPropertyId: id("label"), aggregate: "showAll" },
              { ...base, id: id("total"), name: "total", type: "rollup", relationPropertyId: id("tasks"), targetPropertyId: id("hours"), aggregate: "sum" },
              formula("names"),
            ],
          },
        ],
      };
      const definitions = [definition(id("label"), `[#${id("name")}]&" "&[#${id("hours")}]`), definition(id("names"), `[#${id("tasks")}]&" / "&[#${id("labels")}]&" / "&[#${id("total")}]`)];
      const all: Record<string, RowData> = {
        t1: { db: "tasks", values: { [id("name")]: "open", [id("hours")]: 1 } },
        t2: { db: "tasks", values: { [id("name")]: "secret", [id("hours")]: 2 } },
        p: { db: "projects", edges: { [id("tasks")]: ["t1", "t2"] } },
      };
      const full = run(schema, definitions, all);
      const restricted = run(schema, definitions, { t1: all.t1!, p: { db: "projects", edges: { [id("tasks")]: ["t1"] } } });
      // The full pass really does see the hidden row, so the restricted assertions below can fail.
      expect(at(full, "p", id("names"))).toBe("open 1, secret 2 / open 1, secret 2 / 3");
      expect([...full.cells.keys()].some((key) => key.startsWith("t2"))).toBe(true);
      expect(at(restricted, "p", id("names"))).toBe("open 1 / open 1 / 1");
      expect(at(restricted, "p", id("count"))).toBe(1);
      expect([...restricted.cells.keys()].some((key) => key.startsWith("t2"))).toBe(false);
      expect(at(restricted, "p", id("total"))).toBe(1);
      expect(JSON.stringify([...restricted.cells.values()].map(valueOf))).not.toMatch(/secret/);
    });

    it("an empty database and an empty formula give no and Empty cells", () => {
      const schema = single(text("t"), formula("f"));
      expect(run(schema, [definition(id("f"), "1")], {}).cells.size).toBe(0);
      expect(at(run(schema, [definition(id("f"), "")], { r: { db: "db" } }), "r", id("f"))).toStrictEqual(EMPTY);
    });

    it("ignores a previous result from a different read set, principal, zone, version, budget or schema", () => {
      const schema = single(number("a"), formula("b"));
      const defs = [definition(id("b"), `[#${id("a")}]`)];
      const first = run(schema, defs, { r: { db: "db", values: { [id("a")]: 1 } } });
      const later = { r: { db: "db", values: { [id("a")]: 2 } } };
      // With a matching key and nothing marked dirty, the stale value is reused: the control case.
      expect(at(run(schema, defs, later, { previous: first.state, dirty: [] }), "r", id("b"))).toBe(1);
      const changes: Overrides[] = [
        { readSet: { hash: "other" } },
        { zone: { ...UTC, name: "Etc/Other" } },
        { zone: { ...UTC, tzdataVersion: "next" } },
        { maxLanguageVersion: 2 },
        { cellFuel: 999 },
      ];
      for (const change of changes) expect([change, at(run(schema, defs, later, { previous: first.state, dirty: [], ...change }), "r", id("b"))]).toStrictEqual([change, 2]);
      const renamed = single(number("a"), { ...formula("b"), name: "renamed" });
      expect(at(run(renamed, defs, later, { previous: first.state, dirty: [] }), "r", id("b"))).toBe(2);
    });

    it("a rollup follows its target in and out of being date-typed, and out of a cycle, incrementally", () => {
      const schema = single(
        text("name"),
        { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "db" },
        { ...base, id: id("latest"), name: "latest", type: "rollup", relationPropertyId: id("link"), targetPropertyId: id("t"), aggregate: "max" },
        formula("t"),
      );
      const rows = { r: { db: "db" } };
      const steps = [`DATE(2024;1;1)`, "1", `[#${id("latest")}]`, "2", "TODAY()"];
      let state = run(schema, [definition(id("t"), steps[0]!)], rows).state;
      const seen: unknown[] = [];
      steps.slice(1).forEach((source, i) => {
        const defs = [definition(id("t"), source, { rev: i + 1 })];
        const incremental = run(schema, defs, rows, { previous: state, dirty: [] });
        const full = run(schema, defs, rows);
        expect([...incremental.cells.entries()].sort()).toEqual([...full.cells.entries()].sort());
        seen.push(at(full, "r", id("latest")));
        state = incremental.state;
      });
      expect(seen).toStrictEqual([EMPTY, errorValue("#REF!", "cycle"), EMPTY, DATE_EMPTY]);
    });

    it("an incremental pass handles rows added and removed between passes", () => {
      const schema: SchemaSnapshot = {
        databases: [
          { id: "items", titlePropertyId: id("label"), properties: [text("label"), number("qty"), formula("double")] },
          { id: "db", titlePropertyId: id("name"), properties: [text("name"), { ...base, id: id("link"), name: "link", type: "relation", targetDatabaseId: "items" }, { ...base, id: id("sum"), name: "sum", type: "rollup", relationPropertyId: id("link"), targetPropertyId: id("double"), aggregate: "sum" }, formula("f")] },
        ],
      };
      const defs = [definition(id("double"), `[#${id("qty")}]*2`), definition(id("f"), `[#${id("link")}]&" "&[#${id("sum")}]`)];
      const rows: Record<string, RowData> = { a: { db: "items", values: { [id("label")]: "A", [id("qty")]: 1 } }, o: { db: "db", edges: { [id("link")]: ["a"] } } };
      const first = run(schema, defs, rows);
      rows.b = { db: "items", values: { [id("label")]: "B", [id("qty")]: 5 } };
      rows.o!.edges![id("link")] = ["a", "b"];
      const added = run(schema, defs, rows, { previous: first.state, dirty: [{ rowId: "o", propertyId: id("link") }] });
      expect(at(added, "o", id("f"))).toBe("A, B 12");
      expect([...added.cells.entries()].sort()).toEqual([...run(schema, defs, rows).cells.entries()].sort());
      delete rows.a;
      rows.o!.edges![id("link")] = ["b"];
      const removed = run(schema, defs, rows, { previous: added.state, dirty: [{ rowId: "o", propertyId: id("link") }] });
      expect(at(removed, "o", id("f"))).toBe("B 10");
      expect(removed.cells.has(cellKey("a", id("double")))).toBe(false);
      expect([...removed.cells.entries()].sort()).toEqual([...run(schema, defs, rows).cells.entries()].sort());
    });
  });
});
