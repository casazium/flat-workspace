import type { FormulaDefinition, Property } from "@workspace/schema";
import { cellKey, evaluate, type EvaluateInput, type EvaluationState, type RowSource, type SchemaSnapshot, type StoredValue } from "./eval/evaluate.ts";
import { FUEL_V1 } from "./eval/fuel.ts";
import { errorValue, type Value } from "./eval/value.ts";
import { toStored, type PropertyContext } from "./forms.ts";
import { rng, type CorpusContext } from "./testing.ts";

/**
 * Test code shared by the evaluator's unit tests and the three-engine browser spec, which loads this module as is.
 * It must stay free of Node APIs.
 */

const base = { version: 0, deletedAt: null };

/** One corpus formula, written with names, evaluated on the corpus row. A non-value state throws. */
export function runCorpusFormula(context: CorpusContext, text: string): Value {
  const formulaId = "p_corpusformulaxxxxxxxxx";
  const propertyContext: PropertyContext = context.properties.map((p) => ({ id: p.id, name: p.name, state: "live" as const }));
  const stored = toStored([{ t: "text", text }], propertyContext, "");
  if (!stored.ok) throw new Error(stored.errors[0]!.code);
  const properties: Property[] = context.properties.map((p): Property => {
    switch (p.type) {
      case "number":
        return { ...base, id: p.id, name: p.name, type: "number", format: "plain" };
      case "checkbox":
      case "date":
      case "text":
        return { ...base, id: p.id, name: p.name, type: p.type };
      default:
        return { ...base, id: p.id, name: p.name, type: "multiSelect", options: [...(p.options ?? [])] };
    }
  });
  properties.push({ ...base, id: formulaId, name: "F", type: "formula" });
  const definition: FormulaDefinition = { propertyId: formulaId, databaseId: "db", languageVersion: 1, source: stored.source, rev: 0, disabled: false, updatedBy: null, updatedAt: context.clockUtc };
  const row = context.row as Record<string, StoredValue>;
  const result = evaluate({
    schema: { databases: [{ id: "db", titlePropertyId: properties[0]!.id, properties }] },
    definitions: new Map([[formulaId, definition]]),
    rows: { rowIds: () => ["row"], getValue: (_, propertyId) => row[propertyId] ?? null, getEdges: () => [] },
    readSet: { hash: "corpus" },
    principal: "member",
    clock: { nowUtcMs: Date.parse(context.clockUtc) },
    zone: { name: context.zone, tzdataVersion: "corpus", initialOffsetSec: 0, transitions: [] },
    maxLanguageVersion: 1,
    budgets: { cellFuel: FUEL_V1.cellFuel, passFuel: FUEL_V1.passFuel },
  });
  const cell = result.cells.get(cellKey("row", formulaId))!;
  if (cell.kind === "value") return cell.value;
  if (cell.kind === "error") return errorValue(cell.error, cell.reason);
  throw new Error(`state ${cell.kind}`);
}

/** FNV-1a over UTF-16 units. */
export function fnv(text: string, hash = 2166136261): number {
  let h = hash;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
}

const id = (name: string) => `p_${name.padEnd(22, "x")}`;
const prop = (name: string, extra: Record<string, unknown>): Property => ({ ...base, id: id(name), name, ...extra }) as Property;
const ref = (name: string) => `[#${id(name)}]`;

/**
 * A fixed workload over three related databases: every function family, rollups of every kind, relation titles that
 * are formulas, a cycle, a zone with transitions, and incremental passes after seeded edits and clock steps. The hash
 * covers every cell of every pass, fuel included, so engines must agree on values and on cost.
 */
export function evaluatorWorkload(): { hash: number; passes: number; cells: number } {
  const schema: SchemaSnapshot = {
    databases: [
      { id: "people", titlePropertyId: id("pname"), properties: [prop("pname", { type: "text" }), prop("born", { type: "date" })] },
      {
        id: "items",
        titlePropertyId: id("ititle"),
        properties: [
          prop("label", { type: "text" }),
          prop("qty", { type: "number", format: "plain" }),
          prop("price", { type: "number", format: "plain" }),
          prop("done", { type: "checkbox" }),
          prop("tag", { type: "select", options: [{ id: "red", name: "Red" }, { id: "blue", name: "Bleu\u0301" }] }),
          prop("tags", { type: "multiSelect", options: [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }] }),
          prop("owner", { type: "relation", targetDatabaseId: "people" }),
          prop("due", { type: "date" }),
          prop("ititle", { type: "formula" }),
          prop("total", { type: "formula" }),
          prop("later", { type: "formula" }),
          prop("words", { type: "formula" }),
          prop("maths", { type: "formula" }),
        ],
      },
      {
        id: "orders",
        titlePropertyId: id("code"),
        properties: [
          prop("code", { type: "text" }),
          prop("oitems", { type: "relation", targetDatabaseId: "items" }),
          prop("sum", { type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("total"), aggregate: "sum" }),
          prop("avg", { type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("price"), aggregate: "average" }),
          prop("first", { type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("later"), aggregate: "min" }),
          prop("last", { type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("due"), aggregate: "max" }),
          prop("owners", { type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("owner"), aggregate: "showAll" }),
          prop("count", { type: "rollup", relationPropertyId: id("oitems"), targetPropertyId: id("label"), aggregate: "count" }),
          prop("summary", { type: "formula" }),
          prop("clock", { type: "formula" }),
          prop("loopa", { type: "formula" }),
          prop("loopb", { type: "formula" }),
          prop("heavy", { type: "formula" }),
          prop("burn", { type: "formula" }),
        ],
      },
    ],
  };
  const sources: Record<string, string> = {
    ititle: `UPPER(${ref("label")})&IF(${ref("done")};" ✓";"")`,
    total: `ROUND(${ref("qty")}*${ref("price")}*1.0825;2)`,
    later: `IF(ISBLANK(${ref("due")});"";EDATE(${ref("due")};${ref("qty")}))`,
    words: `PROPER(SUBSTITUTE(${ref("label")};"-";" "))&" / "&${ref("tag")}&" / "&${ref("tags")}&" / "&${ref("owner")}`,
    maths: `MOD(${ref("price")};0.07)+CEILING(${ref("qty")}/3;0.25)+POWER(${ref("price")};0.5)+LN(${ref("qty")}+1)+SQRT(${ref("qty")})`,
    summary: `${ref("code")}&": "&${ref("sum")}&" avg "&ROUND(${ref("avg")};3)&" from "&${ref("first")}&" to "&${ref("last")}&" by "&${ref("owners")}&" "&${ref("oitems")}`,
    clock: `IF(${ref("count")}>1;DAYS(NOW();${ref("last")})&" "&HOUR(NOW())&" "&WEEKDAY(TODAY());"")`,
    loopa: `IFERROR(${ref("loopb")};0)+1`,
    loopb: `${ref("loopa")}*2`,
    burn: `IFERROR(LEN(REPT(${ref("code")}&" ";${ref("count")}*1000));"capped")`,
    heavy: `IFERROR(LEN(REPT(${ref("code")};${ref("count")}*3000));"too much")&SEARCH("o";${ref("summary")})`,
  };
  const definitions = new Map<string, FormulaDefinition>(
    Object.entries(sources).map(([name, source]) => [id(name), { propertyId: id(name), databaseId: "", languageVersion: 1, source, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-24T00:00:00.000Z" }]),
  );

  const next = rng(20261124);
  const values = new Map<string, Map<string, StoredValue>>();
  const edges = new Map<string, Map<string, string[]>>();
  const rowsOf = new Map<string, string[]>([["people", []], ["items", []], ["orders", []]]);
  const set = (rowId: string, name: string, value: StoredValue) => values.get(rowId)!.set(id(name), value);
  const link = (rowId: string, name: string, targets: string[]) => edges.get(rowId)!.set(id(name), targets);
  const add = (db: string, rowId: string) => {
    rowsOf.get(db)!.push(rowId);
    values.set(rowId, new Map());
    edges.set(rowId, new Map());
  };
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
  const randomItem = () => {
    const rowId = `i${next(30)}`;
    switch (next(7)) {
      case 0:
        set(rowId, "qty", next(4) === 0 ? null : next(20) - 5);
        return { rowId, propertyId: id("qty") };
      case 1:
        set(rowId, "price", next(100000) / 100);
        return { rowId, propertyId: id("price") };
      case 2:
        set(rowId, "label", ["", "fix-the-bug", "ﬁle", "İstanbul", "ß-straße", "e\u0301"][next(6)]!);
        return { rowId, propertyId: id("label") };
      case 3:
        set(rowId, "done", next(2) === 0);
        return { rowId, propertyId: id("done") };
      case 4:
        set(rowId, "due", next(3) === 0 ? null : next(2) === 0 ? day(next(400)) : `${day(next(400))}T0${next(10)}:30:00-05:00`);
        return { rowId, propertyId: id("due") };
      case 5:
        link(rowId, "owner", next(3) === 0 ? [] : [`p${next(8)}`]);
        return { rowId, propertyId: id("owner") };
      default:
        set(rowId, "tags", ["b", "a", "gone"].slice(next(3)));
        return { rowId, propertyId: id("tags") };
    }
  };
  for (let i = 0; i < 8; i++) {
    add("people", `p${i}`);
    set(`p${i}`, "pname", i === 3 ? "" : `Person ${i}`);
    set(`p${i}`, "born", day(-10000 + i * 1000));
  }
  for (let i = 0; i < 30; i++) {
    add("items", `i${i}`);
    set(`i${i}`, "tag", i % 3 === 0 ? "red" : i % 3 === 1 ? "blue" : null);
  }
  for (let i = 0; i < 30; i++) for (let j = 0; j < 7; j++) randomItem();
  for (let i = 0; i < 10; i++) {
    add("orders", `o${i}`);
    set(`o${i}`, "code", `ORD-${100 + i}`);
    link(`o${i}`, "oitems", Array.from({ length: next(5) }, () => `i${next(30)}`));
  }

  const rows: RowSource = {
    rowIds: (db) => rowsOf.get(db) ?? [],
    getValue: (rowId, propertyId) => values.get(rowId)?.get(propertyId) ?? null,
    getEdges: (rowId, relationId) => edges.get(rowId)?.get(relationId) ?? [],
  };
  const zone = {
    name: "Test/Shift",
    tzdataVersion: "workload",
    initialOffsetSec: -18000,
    transitions: [
      { atUtcMs: Date.UTC(2026, 2, 8, 7), offsetSec: -14400 },
      { atUtcMs: Date.UTC(2026, 10, 1, 6), offsetSec: -18000 },
    ],
  };
  let clock = Date.UTC(2026, 2, 7, 12);
  const input = (previous: EvaluationState | undefined, dirty: EvaluateInput["dirty"]): EvaluateInput => ({
    schema,
    definitions,
    rows,
    readSet: { hash: "workload" },
    principal: "member",
    clock: { nowUtcMs: clock },
    zone,
    maxLanguageVersion: 1,
    budgets: { cellFuel: 2000, passFuel: 12_000 },
    ...(previous === undefined ? {} : { previous }),
    ...(dirty === undefined ? {} : { dirty }),
  });

  let hash = 2166136261;
  let cells = 0;
  let state: EvaluationState | undefined;
  const passes = 25;
  for (let pass = 0; pass < passes; pass++) {
    const dirty: { rowId: string; propertyId: string }[] = [];
    if (pass > 0) {
      for (let i = next(4); i > 0; i--) dirty.push(randomItem());
      if (next(3) === 0) {
        const order = `o${next(10)}`;
        link(order, "oitems", Array.from({ length: next(5) }, () => `i${next(30)}`));
        dirty.push({ rowId: order, propertyId: id("oitems") });
      }
      if (next(2) === 0) {
        const person = `p${next(8)}`;
        set(person, "pname", `Renamed ${pass}`);
        dirty.push({ rowId: person, propertyId: id("pname") });
      }
      clock += next(3) * 86_400_000 + next(3600) * 1000;
    }
    const result = evaluate(input(state, pass === 0 ? undefined : dirty));
    for (const [key, cell] of [...result.cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) hash = fnv(JSON.stringify([key, cell]), hash);
    cells += result.cells.size;
    state = result.state;
  }
  return { hash, passes, cells };
}
