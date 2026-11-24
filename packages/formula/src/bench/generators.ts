import type { FormulaDefinition, Property } from "@workspace/schema";
import { evaluateInternal, cellKey, type CellKey, type RowSource, type SchemaSnapshot, type StoredValue } from "../eval/evaluate.ts";
import { FUEL_V1, type FuelKind } from "../eval/fuel.ts";
import type { WorkCounter } from "../eval/work.ts";
import type { ZoneData } from "../eval/zone.ts";
import { FUNCTIONS } from "../registry.ts";
import { BINARY_OPS } from "../tree.ts";

/**
 * Adversarial generators (design: evaluator plan, PR 8). Every charge kind, every registry function and every
 * operator maps to at least one generator. PR 8's work-counter test runs them all; PR 9 times them.
 */

export type TextShape = "latin" | "combining" | "hangul";
/** A formula on the main row, or (with `measured`) one of the workload's rollup properties. */
export type Generator = { id: string; covers: readonly string[]; source?: string; measured?: string };

/** Each item's tags: a List the item's own formula reads, which rollups then flatten. */
const TAGS = Array.from({ length: 64 }, (_, i) => `t${i}`);
const BAGS = 16;

export const propertyId = (name: string) => `p_${name.padEnd(22, "x")}`;
const ref = (name: string) => `[#${propertyId(name)}]`;
const base = { version: 0, deletedAt: null };

/** Argument shapes: big text, a text List, a number List, a DateTime List, a small number. */
const SHAPES: Record<string, string> = { T: ref("t"), L: ref("labels"), N: ref("nums"), D: ref("dues"), S: "2" };

/** Every registry function, called with each argument shape in every slot and in the first slot only. */
function functionGenerators(): Generator[] {
  const out: Generator[] = [];
  for (const [name, info] of FUNCTIONS) {
    const arity = Math.max(info.min, 0);
    if (arity === 0) {
      out.push({ id: `${name}()`, covers: [name], source: `${name}()` });
      continue;
    }
    for (const shape of ["T", "L", "N", "D"]) {
      const all = Array.from({ length: arity }, () => SHAPES[shape]!);
      const first = [SHAPES[shape]!, ...Array.from({ length: arity - 1 }, () => SHAPES.S!)];
      out.push({ id: `${name}(${shape}*)`, covers: [name], source: `${name}(${all.join(";")})` });
      if (arity > 1) out.push({ id: `${name}(${shape},S)`, covers: [name], source: `${name}(${first.join(";")})` });
    }
  }
  return out;
}

/** Every binary operator on each pair of like shapes, and the unary operators. */
function operatorGenerators(): Generator[] {
  const out: Generator[] = [];
  for (const op of BINARY_OPS) for (const shape of ["T", "L", "N", "D"]) out.push({ id: `${shape}${op}${shape}`, covers: [op], source: `${SHAPES[shape]}${op}${SHAPES[shape]}` });
  for (const shape of ["T", "L", "D"]) {
    out.push({ id: `-${shape}`, covers: ["unary -"], source: `-${SHAPES[shape]}` });
    out.push({ id: `${shape}%`, covers: ["%"], source: `${SHAPES[shape]}%` });
  }
  return out;
}

/** The worst known inputs for particular charge sites. */
const TARGETED: Generator[] = [
  { id: "read text", covers: ["read:text"], source: ref("t") },
  { id: "read url", covers: ["read:url"], source: ref("u") },
  { id: "read long date string", covers: ["read:date"], source: ref("dstr") },
  { id: "read long select id", covers: ["read:select"], source: ref("sel") },
  { id: "read multi-select", covers: ["read:multiSelect"], source: ref("m") },
  { id: "read person", covers: ["read:person"], source: ref("p") },
  { id: "relation with text titles", covers: ["read:relation"], source: ref("link") },
  { id: "relation with DateTime titles", covers: ["read:relation"], source: ref("dlink") },
  { id: "relation with computed List titles", covers: ["read:relation"], source: ref("blink") },
  { id: "REPT output", covers: ["REPT"], source: `REPT(${ref("t")};2)` },
  { id: "REPT from a short text", covers: ["REPT"], source: 'REPT("ab";16000)' },
  { id: "SUBSTITUTE growth", covers: ["SUBSTITUTE"], source: `SUBSTITUTE(${ref("t")};"a";"bb")` },
  { id: "SEARCH anagram-dense", covers: ["SEARCH"], source: `SEARCH("ab";${ref("t")})` },
  { id: "FIND absent", covers: ["FIND"], source: `FIND("zz";${ref("t")})` },
  { id: "text literal", covers: ["literal"], source: `LEN("${"x".repeat(2000)}")` },
  { id: "MOD widest gap", covers: ["MOD"], source: "MOD(1E300;3E-300)" },
  { id: "CEILING widest gap", covers: ["CEILING"], source: "CEILING(1E-300;1E300)" },
  { id: "FLOOR widest gap", covers: ["FLOOR"], source: "FLOOR(1E300;7E-300)" },
  { id: "decimal add, widest gap", covers: ["+"], source: "1E300+1E-300" },
  { id: "decimal add", covers: ["+"], source: `${ref("n")}+0.2` },
  { id: "whole power", covers: ["^"], source: "1.0001^1000000" },
  { id: "real power", covers: ["POWER"], source: "POWER(2;0.5)" },
  { id: "SUM of decimals", covers: ["SUM"], source: `SUM(${ref("nums")})` },
  { id: "MEDIAN of decimals", covers: ["MEDIAN"], source: `MEDIAN(${ref("nums")})` },
  { id: "MIN over DateTimes", covers: ["MIN"], source: `MIN(${ref("dues")})` },
  { id: "MAX over DateTimes", covers: ["MAX"], source: `MAX(${ref("dues")})` },
  { id: "MIN over Dates", covers: ["MIN"], source: `MIN(${ref("days")})` },
  { id: "MAX over Dates and a DateTime", covers: ["MAX"], source: `MAX(${ref("days")};${ref("one")})` },
  { id: "Dates against DateTimes", covers: ["="], source: `${ref("days")}=${ref("dues")}` },
  { id: "DB.HAS Dates for a DateTime", covers: ["DB.HAS"], source: `DB.HAS(${ref("days")};${ref("one")})` },
  { id: "Dates as text", covers: ["&"], source: `${ref("days")}&""` },
  { id: "rollup min of Dates", covers: ["rollup:min"], measured: "rdaymin" },
  { id: "Date against DateTime", covers: ["<"], source: `${ref("d")}<${ref("one")}` },
  { id: "DateTimes as text", covers: ["&"], source: `${ref("dues")}&""` },
  { id: "DB.HAS text", covers: ["DB.HAS"], source: `DB.HAS(${ref("labels")};"zz")` },
  { id: "DB.HAS DateTime", covers: ["DB.HAS"], source: `DB.HAS(${ref("dues")};${ref("one")})` },
  { id: "DATEVALUE of a List", covers: ["DATEVALUE"], source: `DATEVALUE(${ref("labels")})` },
];

const ROLLUPS: Generator[] = [
  { id: "rollup count", covers: ["rollup:count"], measured: "rcount" },
  { id: "rollup sum of decimals", covers: ["rollup:sum"], measured: "rsum" },
  { id: "rollup average", covers: ["rollup:average"], measured: "ravg" },
  { id: "rollup min of DateTimes", covers: ["rollup:min"], measured: "rmin" },
  { id: "rollup max of DateTimes", covers: ["rollup:max"], measured: "rmax" },
  { id: "rollup showAll of Lists", covers: ["rollup:showAll"], measured: "rtags" },
  { id: "rollup showAll of computed Lists", covers: ["rollup:showAll"], measured: "rlists" },
  { id: "rollup sum of computed Lists", covers: ["rollup:sum"], measured: "rlistsum" },
  { id: "rollup showAll of text", covers: ["rollup:showAll"], measured: "labels" },
];

export const GENERATORS: readonly Generator[] = [...functionGenerators(), ...operatorGenerators(), ...TARGETED, ...ROLLUPS];

/** Everything the table must cover: registry functions, operators, stored reads, relations, literals and rollups. */
export const REQUIRED_COVERAGE: readonly string[] = [
  ...FUNCTIONS.keys(),
  ...BINARY_OPS,
  "unary -",
  "%",
  "literal",
  ...["text", "url", "date", "select", "multiSelect", "person", "relation"].map((type) => `read:${type}`),
  ...["count", "sum", "average", "min", "max", "showAll"].map((kind) => `rollup:${kind}`),
];

/** Charged only to the pass by the dirty check, never to a cell, so no cell generator can reach it. */
export const PASS_ONLY_KINDS: readonly FuelKind[] = ["edgeCheck"];

/** What a table fails to cover. */
export function missingCoverage(generators: readonly Generator[], required: readonly string[] = REQUIRED_COVERAGE): string[] {
  const covered = new Set(generators.flatMap((generator) => generator.covers));
  return required.filter((item) => !covered.has(item));
}

// ---- The workload the generators run against. ----

function textOf(shape: TextShape, codePoints: number): string {
  const units =
    shape === "latin" ? ["b", "a"] : shape === "combining" ? [String.fromCodePoint(0x65), String.fromCodePoint(0x301)] : [String.fromCodePoint(0x1100), String.fromCodePoint(0x1161)];
  let text = "";
  for (let i = 0; i < codePoints; i++) text += units[i % 2]!;
  return text;
}

/** A zone dense with transitions around the workload's dates: every hour, swinging between -18 and +18 hours. */
export function denseZone(count: number): ZoneData {
  const start = Date.UTC(2024, 0, 1);
  return {
    name: "Test/Dense",
    tzdataVersion: "bench",
    initialOffsetSec: 0,
    transitions: Array.from({ length: count }, (_, i) => ({ atUtcMs: start + i * 3_600_000, offsetSec: i % 2 === 0 ? 64_800 : -64_800 })),
  };
}

export type Workload = {
  schema: SchemaSnapshot;
  definitions: Map<string, FormulaDefinition>;
  rows: RowSource;
  zone: ZoneData;
  /** The measured cell of each generator, by generator id. */
  cells: Map<string, CellKey>;
};

/** One pass's worth of data at `size` items, with every generator as a property of the main row. */
export function buildWorkload(generators: readonly Generator[], size: number, shape: TextShape): Workload {
  const prop = (name: string, extra: Record<string, unknown>): Property => ({ ...base, id: propertyId(name), name, ...extra }) as Property;
  const rollupOf = (name: string, relation: string, target: string, aggregate: string) => prop(name, { type: "rollup", relationPropertyId: propertyId(relation), targetPropertyId: propertyId(target), aggregate });
  const formulas = generators.filter((generator) => generator.source !== undefined).map((generator, i) => ({ generator, name: `g${i}` }));
  const schema: SchemaSnapshot = {
    databases: [
      {
        id: "items",
        titlePropertyId: propertyId("label"),
        properties: [
          prop("label", { type: "text" }),
          prop("val", { type: "number", format: "plain" }),
          prop("due", { type: "date" }),
          prop("day", { type: "date" }),
          prop("itags", { type: "multiSelect", options: TAGS.map((tag) => ({ id: tag, name: `Tag ${tag}` })) }),
          prop("ilist", { type: "formula" }),
        ],
      },
      {
        id: "bags",
        titlePropertyId: propertyId("bagitems"),
        properties: [prop("members", { type: "relation", targetDatabaseId: "items" }), rollupOf("bagitems", "members", "label", "showAll")],
      },
      { id: "events", titlePropertyId: propertyId("when"), properties: [prop("when", { type: "date" })] },
      {
        id: "main",
        titlePropertyId: propertyId("t"),
        properties: [
          prop("t", { type: "text" }),
          prop("u", { type: "url" }),
          prop("n", { type: "number", format: "plain" }),
          prop("d", { type: "date" }),
          prop("one", { type: "date" }),
          prop("dstr", { type: "date" }),
          prop("sel", { type: "select", options: [{ id: "o0", name: "Zero" }] }),
          prop("m", { type: "multiSelect", options: Array.from({ length: size }, (_, i) => ({ id: `o${i}`, name: textOf(shape, 8) + i })) }),
          prop("p", { type: "person" }),
          prop("link", { type: "relation", targetDatabaseId: "items" }),
          prop("dlink", { type: "relation", targetDatabaseId: "events" }),
          prop("blink", { type: "relation", targetDatabaseId: "bags" }),
          rollupOf("nums", "link", "val", "showAll"),
          rollupOf("labels", "link", "label", "showAll"),
          rollupOf("dues", "link", "due", "showAll"),
          rollupOf("days", "link", "day", "showAll"),
          rollupOf("rdaymin", "link", "day", "min"),
          rollupOf("rcount", "link", "val", "count"),
          rollupOf("rsum", "link", "val", "sum"),
          rollupOf("ravg", "link", "val", "average"),
          rollupOf("rmin", "link", "due", "min"),
          rollupOf("rmax", "link", "due", "max"),
          rollupOf("rtags", "link", "itags", "showAll"),
          rollupOf("rlists", "link", "ilist", "showAll"),
          rollupOf("rlistsum", "link", "ilist", "sum"),
          ...formulas.map(({ name }) => prop(name, { type: "formula" })),
        ],
      },
    ],
  };
  const definition = (name: string, source: string, databaseId: string): [string, FormulaDefinition] => [
    propertyId(name),
    { propertyId: propertyId(name), databaseId, languageVersion: 1, source, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-24T00:00:00.000Z" },
  ];
  const definitions = new Map<string, FormulaDefinition>([definition("ilist", ref("itags"), "items")]);
  for (const [key, value] of formulas.map(({ generator, name }) => [propertyId(name), { propertyId: propertyId(name), databaseId: "main", languageVersion: 1, source: generator.source!, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-24T00:00:00.000Z" }] as const)) definitions.set(key, value);
  const values = new Map<string, Map<string, StoredValue>>();
  const edges = new Map<string, Map<string, string[]>>();
  const rowsOf = new Map<string, string[]>([["items", []], ["events", []], ["bags", []], ["main", ["r"]]]);
  const instant = (i: number) => new Date(Date.UTC(2024, 0, 2) + i * 5_400_000).toISOString();
  for (let i = 0; i < size; i++) {
    rowsOf.get("items")!.push(`i${i}`);
    values.set(`i${i}`, new Map<string, StoredValue>([[propertyId("label"), textOf(shape, 16) + i], [propertyId("val"), ((i * 7919) % Math.max(size, 1)) + 0.1], [propertyId("due"), instant(i)], [propertyId("day"), instant(i).slice(0, 10)], [propertyId("itags"), TAGS]]));
    rowsOf.get("events")!.push(`e${i}`);
    values.set(`e${i}`, new Map<string, StoredValue>([[propertyId("when"), instant(i)]]));
  }
  const long = textOf(shape, 16 * size);
  values.set(
    "r",
    new Map<string, StoredValue>([
      [propertyId("t"), long],
      [propertyId("u"), long],
      [propertyId("n"), 0.1],
      [propertyId("d"), "2024-01-03"],
      [propertyId("one"), instant(size)],
      [propertyId("dstr"), `2024-01-03${"x".repeat(16 * size)}`],
      [propertyId("sel"), `o${"0".repeat(16 * size)}`],
      [propertyId("m"), Array.from({ length: size }, (_, i) => `o${i}`)],
      [propertyId("p"), Array.from({ length: size }, (_, i) => textOf(shape, 16) + i)],
    ]),
  );
  // Bags are titled by a List of every item's label, so reading `blink` walks computed Lists read for free.
  for (let b = 0; b < BAGS; b++) {
    rowsOf.get("bags")!.push(`b${b}`);
    edges.set(`b${b}`, new Map([[propertyId("members"), rowsOf.get("items")!.slice()]]));
  }
  edges.set(
    "r",
    new Map([
      [propertyId("link"), rowsOf.get("items")!.slice()],
      [propertyId("dlink"), rowsOf.get("events")!.slice()],
      [propertyId("blink"), rowsOf.get("bags")!.slice()],
    ]),
  );
  const rows: RowSource = {
    rowIds: (db) => rowsOf.get(db) ?? [],
    getValue: (rowId, id) => values.get(rowId)?.get(id) ?? null,
    getEdges: (rowId, id) => edges.get(rowId)?.get(id) ?? [],
  };
  const cells = new Map<string, CellKey>();
  for (const { generator, name } of formulas) cells.set(generator.id, cellKey("r", propertyId(name)));
  for (const generator of generators) if (generator.measured !== undefined) cells.set(generator.id, cellKey("r", propertyId(generator.measured)));
  return { schema, definitions, rows, zone: denseZone(Math.min(32_768, 24 * 400)), cells };
}

export type Measurement = { units: Readonly<Record<FuelKind, number>>; work: Readonly<Record<WorkCounter, number>> };

/** Runs every generator in one pass and returns each measured cell's fuel units and work. */
export function measure(generators: readonly Generator[], size: number, shape: TextShape, cellFuel: number = FUEL_V1.cellFuel): Map<string, Measurement> {
  const workload = buildWorkload(generators, size, shape);
  const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
  const work = new Map<CellKey, Readonly<Record<WorkCounter, number>>>();
  evaluateInternal(
    { schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "bench" }, principal: "member", clock: { nowUtcMs: Date.UTC(2024, 5, 1) }, zone: workload.zone, maxLanguageVersion: 1 },
    { cellFuel, units, work },
  );
  const out = new Map<string, Measurement>();
  for (const [id, key] of workload.cells) {
    const u = units.get(key);
    const w = work.get(key);
    if (u !== undefined && w !== undefined) out.set(id, { units: u, work: w });
  }
  return out;
}

/**
 * How much work each unit of fuel may buy, about twice the worst measured. Text: code points per charged code point
 * (SEARCH over a List joins, normalizes and folds it; folding runs NFC, a case fold and NFC again). Items: per charged item, row or edge. Exact decimals: digits and
 * multiplications per charged addition or step, bounded because doubles span about 650 digits. Sorts: comparisons
 * per charged item, since MEDIAN pays n times the bit length of n before sorting. Edges and zone lookups are exact,
 * and a lookup scans at most 38 intervals.
 */
export type WorkBounds = { textPerCodePoint: number; itemsPerUnit: number; decimalPerUnit: number; sortPerUnit: number; scanPerLookup: number };
export const WORK_BOUNDS: Readonly<WorkBounds> = Object.freeze({ textPerCodePoint: 16, itemsPerUnit: 4, decimalPerUnit: 32, sortPerUnit: 1, scanPerLookup: 38 });

/** Ways a cell's work exceeds what its fuel paid for. Empty means the cell was charged in proportion to its work. */
export function workViolations({ units: u, work: w }: Measurement, bounds: Readonly<WorkBounds> = WORK_BOUNDS): string[] {
  const out: string[] = [];
  const check = (name: string, done: number, allowed: number) => {
    if (done > allowed) out.push(`${name}: ${done} > ${allowed}`);
  };
  check("text", w.textCodePoints, bounds.textPerCodePoint * (16 * u.textPer16CodePoints + u.searchCodePoint));
  check("items", w.listItems, bounds.itemsPerUnit * (u.listItem + u.rollupRow + u.relationEdge));
  check("edges", w.edges, u.relationEdge + u.rollupRow);
  check("zone lookups", w.zoneLookups, u.zoneLookup);
  check("zone scan", w.zoneScan, bounds.scanPerLookup * w.zoneLookups);
  check("exact decimals", w.bigintDigits + w.powerMultiplies, bounds.decimalPerUnit * (u.nonIntegerAdd + u.exponentStep + u.arithmetic));
  check("sort", w.sortCompares, bounds.sortPerUnit * u.listItem);
  return out;
}
