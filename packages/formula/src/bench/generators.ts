import type { FormulaDefinition, Property } from "@workspace/schema";
import { evaluateInternal, cellKey, type CellKey, type RowSource, type SchemaSnapshot, type StoredValue } from "../eval/evaluate.ts";
import { FUEL_V1, type FuelKind } from "../eval/fuel.ts";
import { MAX_TEXT_CODE_POINTS } from "../eval/functions-text.ts";
import { combiningClass, foldCodePoint, lowerCodePoint, nfcFull, passesQuickCheck, titleCodePoint, upperCodePoint } from "../eval/unicode.ts";
import type { WorkCounter } from "../eval/work.ts";
import type { ZoneData } from "../eval/zone.ts";
import { FUNCTIONS } from "../registry.ts";
import { BINARY_OPS } from "../tree.ts";

/**
 * Adversarial generators (design: evaluator plan, PR 8). Every charge kind, every registry function and every
 * operator maps to at least one generator. PR 8's work-counter test runs them all; PR 9 times them.
 */

export type TextShape = keyof typeof SHAPE_UNITS;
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
  { id: "relation with blank titles", covers: ["read:relation"], source: ref("slink") },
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

const cp = (...points: number[]) => points.map((point) => String.fromCodePoint(point));

/** Seeded xorshift, so shapes and sorts are the same on every engine. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

/**
 * Marks from every BMP combining class that have no decomposition, aren't quick-check Maybe and have no case mapping
 * (U+0345's upper case is a starter, which would break `UPPER`'s run), in a seeded random order of 4,096: one run of
 * marks the reordering must sort, with no order a sort could exploit.
 */
function scrambledMarks(): string[] {
  const marks: number[] = [];
  for (let point = 0x300; point < 0x10000; point++) {
    const text = String.fromCodePoint(point);
    if (combiningClass(point) === 0 || !passesQuickCheck(text) || nfcFull(text) !== text) continue;
    if (upperCodePoint(point) !== point || lowerCodePoint(point) !== point || titleCodePoint(point) !== point || foldCodePoint(point) !== point) continue;
    marks.push(point);
  }
  const next = seeded(0x2545f491);
  return Array.from({ length: 4096 }, () => String.fromCodePoint(marks[next() % marks.length]!));
}

/**
 * The code points each shape repeats. Plain text stays below U+0300. These pass the NFC quick check:
 * - Hangul syllables, Cyrillic, CJK and emoji (each a surrogate pair);
 * - `distinct`, 4,096 different CJK ideographs, the largest balance map SEARCH can build;
 * - `tamil` and `hindi`, whose vowel signs and nukta are quick-check Maybe but combine with nothing before them;
 * - `maybeMiss`, first elements of compositions each followed by a Maybe it doesn't compose with, so every second
 *   code point takes the composition lookup (in the BMP and above it).
 *
 * These fail it, and take NFC's slow path:
 * - decomposed jamo;
 * - a base with one mark;
 * - `scrambled`, one long run of marks of many classes in random order;
 * - `deep`, U+1F82 in decomposed form, which recomposes in steps;
 * - `excluded`, a composition exclusion and singletons (U+FA6C becomes a supplementary code point);
 * - `greekTail` and `syllableTail`, composed text that fails as a whole because of one mark at its end (see `TAILS`).
 *
 * `anagrams` and `syllableAnagrams` are dense in a needle's code points but never contain it.
 */
const SHAPE_UNITS = {
  latin: ["b", "a"],
  anagrams: ["c", "b", "a"],
  syllables: cp(0xd55c, 0xae00),
  syllableAnagrams: cp(0xac00, 0xb098, 0xb2e4),
  cyrillic: cp(0x43f, 0x440, 0x438, 0x432),
  cjk: cp(0x6f22, 0x5b57, 0x6587),
  emoji: cp(0x1f600, 0x1f389),
  distinct: Array.from({ length: 4096 }, (_, i) => String.fromCodePoint(0x4e00 + i)),
  hangul: cp(0x1100, 0x1161),
  combining: cp(0x65, 0x301),
  scrambled: scrambledMarks(),
  deep: cp(0x3b1, 0x313, 0x300, 0x345),
  excluded: cp(0x958, 0x2126, 0xfa6c),
  tamil: cp(0xb95, 0xbbe),
  hindi: cp(0x92c, 0x921, 0x93c, 0x93e),
  maybeMiss: cp(0xb92, 0xbbe, 0x1100, 0x11a8, 0x78, 0x30c, 0x11347, 0x114b0),
  greekTail: cp(0x1f82),
  syllableTail: cp(0xac00, 0xb098),
} satisfies Record<string, readonly string[]>;

export const TEXT_SHAPES = Object.freeze(Object.keys(SHAPE_UNITS) as TextShape[]);

function textOf(shape: TextShape, codePoints: number): string {
  const units: readonly string[] = SHAPE_UNITS[shape];
  let text = "";
  for (let i = 0; i < codePoints; i++) text += units[i % units.length]!;
  return text;
}

/**
 * The mark a tail shape puts in place of its long text's last code point: U+0301 after U+1F82 makes all of the text
 * fail, four code points per unit; U+11A8 composes with the LV syllable before it. Labels and option names have none.
 */
const TAILS: Partial<Record<TextShape, string>> = { greekTail: "\u0301", syllableTail: "\u11a8" };

/** A shape's long text: 16 code points per item, cut to the text cap, ending in its tail if it has one. */
export function longText(shape: TextShape, size: number): string {
  const length = Math.min(16 * size, MAX_TEXT_CODE_POINTS);
  const tail = TAILS[shape];
  if (tail === undefined || length === 0) return textOf(shape, length);
  return textOf(shape, length - 1) + tail;
}

/** A seeded permutation of 0 to n - 1, so sorts see shuffled values the same way on every engine. */
function shuffled(n: number): number[] {
  const out = Array.from({ length: n }, (_, i) => i);
  let state = 0x9e3779b9;
  for (let i = n - 1; i > 0; i--) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const j = (state >>> 0) % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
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
/**
 * `copies` main rows share the same data, so one generator's cell can be timed many times in one pass. `minimal` keeps
 * only the main-row properties the generators read (and what those read), so a pass checks nothing else.
 */
export function buildWorkload(generators: readonly Generator[], size: number, shape: TextShape, copies = 1, minimal = false): Workload {
  const mainRows = copies === 1 ? ["r"] : Array.from({ length: copies }, (_, i) => `r${i}`);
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
      // Rows with blank titles: reading a relation to them costs its edges and nothing else.
      { id: "stubs", titlePropertyId: propertyId("stubname"), properties: [prop("stubname", { type: "text" })] },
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
          prop("slink", { type: "relation", targetDatabaseId: "stubs" }),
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
          rollupOf("rstubs", "slink", "stubname", "showAll"),
          ...formulas.map(({ name }) => prop(name, { type: "formula" })),
        ],
      },
    ],
  };
  if (minimal) {
    const main = schema.databases.find((database) => database.id === "main")!;
    const byId = new Map(main.properties.map((property) => [property.id, property]));
    const keep = new Set<string>([propertyId("t")]);
    const visit = (id: string) => {
      const property = byId.get(id);
      if (property === undefined || keep.has(id)) return;
      keep.add(id);
      if (property.type === "rollup") visit(property.relationPropertyId);
    };
    for (const { generator, name } of formulas) {
      visit(propertyId(name));
      for (const match of generator.source!.matchAll(/\[#(p_[a-z0-9x]+)\]/g)) visit(match[1]!);
    }
    for (const generator of generators) if (generator.measured !== undefined) visit(propertyId(generator.measured));
    (main as { properties: readonly Property[] }).properties = main.properties.filter((property) => keep.has(property.id));
  }
  const definition = (name: string, source: string, databaseId: string): [string, FormulaDefinition] => [
    propertyId(name),
    { propertyId: propertyId(name), databaseId, languageVersion: 1, source, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-24T00:00:00.000Z" },
  ];
  const definitions = new Map<string, FormulaDefinition>([definition("ilist", ref("itags"), "items")]);
  for (const [key, value] of formulas.map(({ generator, name }) => [propertyId(name), { propertyId: propertyId(name), databaseId: "main", languageVersion: 1, source: generator.source!, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-24T00:00:00.000Z" }] as const)) definitions.set(key, value);
  const values = new Map<string, Map<string, StoredValue>>();
  const edges = new Map<string, Map<string, string[]>>();
  const rowsOf = new Map<string, string[]>([["items", []], ["events", []], ["bags", []], ["stubs", []], ["main", mainRows]]);
  const instant = (i: number) => new Date(Date.UTC(2024, 0, 2) + i * 5_400_000).toISOString();
  const order = shuffled(size);
  for (let i = 0; i < size; i++) {
    rowsOf.get("items")!.push(`i${i}`);
    values.set(`i${i}`, new Map<string, StoredValue>([[propertyId("label"), textOf(shape, 16) + i], [propertyId("val"), order[i]! + 0.1], [propertyId("due"), instant(i)], [propertyId("day"), instant(i).slice(0, 10)], [propertyId("itags"), TAGS]]));
    rowsOf.get("events")!.push(`e${i}`);
    rowsOf.get("stubs")!.push(`s${i}`);
    values.set(`e${i}`, new Map<string, StoredValue>([[propertyId("when"), instant(i)]]));
  }
  const long = longText(shape, size);
  const mainValues = new Map<string, StoredValue>([
    [propertyId("t"), long],
    [propertyId("u"), long],
    [propertyId("n"), 0.1],
    [propertyId("d"), "2024-01-03"],
    [propertyId("one"), instant(size)],
    [propertyId("dstr"), `2024-01-03${"x".repeat(16 * size)}`],
    [propertyId("sel"), `o${"0".repeat(16 * size)}`],
    [propertyId("m"), Array.from({ length: size }, (_, i) => `o${i}`)],
    [propertyId("p"), Array.from({ length: size }, (_, i) => textOf(shape, 16) + i)],
  ]);
  for (const row of mainRows) values.set(row, mainValues);
  // Bags are titled by a List of every item's label, so reading `blink` walks computed Lists read for free.
  for (let b = 0; b < BAGS; b++) {
    rowsOf.get("bags")!.push(`b${b}`);
    edges.set(`b${b}`, new Map([[propertyId("members"), rowsOf.get("items")!.slice()]]));
  }
  const mainEdges = new Map([
    [propertyId("link"), rowsOf.get("items")!.slice()],
    [propertyId("dlink"), rowsOf.get("events")!.slice()],
    [propertyId("blink"), rowsOf.get("bags")!.slice()],
    [propertyId("slink"), rowsOf.get("stubs")!.slice()],
  ]);
  for (const row of mainRows) edges.set(row, mainEdges);
  const rows: RowSource = {
    rowIds: (db) => rowsOf.get(db) ?? [],
    getValue: (rowId, id) => values.get(rowId)?.get(id) ?? null,
    getEdges: (rowId, id) => edges.get(rowId)?.get(id) ?? [],
  };
  const cells = new Map<string, CellKey>();
  for (const { generator, name } of formulas) cells.set(generator.id, cellKey(mainRows[0]!, propertyId(name)));
  for (const generator of generators) if (generator.measured !== undefined) cells.set(generator.id, cellKey(mainRows[0]!, propertyId(generator.measured)));
  return { schema, definitions, rows, zone: denseZone(Math.min(32_768, 24 * 400)), cells };
}

export type Measurement = { units: Readonly<Record<FuelKind, number>>; work: Readonly<Record<WorkCounter, number>> };

/** Runs every generator in one pass and returns each measured cell's fuel units and work. */
export function measure(generators: readonly Generator[], size: number, shape: TextShape, cellFuel: number = FUEL_V1.cellFuel): Map<string, Measurement> {
  const workload = buildWorkload(generators, size, shape);
  const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
  const work = new Map<CellKey, Readonly<Record<WorkCounter, number>>>();
  evaluateInternal(
    // No pass budget: hundreds of heavy cells share one pass here, and every one must be measured.
    { schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "bench" }, principal: "member", clock: { nowUtcMs: Date.UTC(2024, 5, 1) }, zone: workload.zone, maxLanguageVersion: 1, budgets: { passFuel: Number.MAX_SAFE_INTEGER } },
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
 * per charged item, since MEDIAN pays n times a quarter of the bit length of n before sorting. Edges and zone lookups are exact,
 * and a lookup scans at most 38 intervals.
 */
export type WorkBounds = { textPerCodePoint: number; itemsPerUnit: number; decimalPerUnit: number; sortPerUnit: number; scanPerLookup: number };
export const WORK_BOUNDS: Readonly<WorkBounds> = Object.freeze({ textPerCodePoint: 16, itemsPerUnit: 4, decimalPerUnit: 32, sortPerUnit: 4, scanPerLookup: 38 });

/** Ways a cell's work exceeds what its fuel paid for. Empty means the cell was charged in proportion to its work. */
export function workViolations({ units: u, work: w }: Measurement, bounds: Readonly<WorkBounds> = WORK_BOUNDS): string[] {
  const out: string[] = [];
  const check = (name: string, done: number, allowed: number) => {
    if (done > allowed) out.push(`${name}: ${done} > ${allowed}`);
  };
  check("text", w.textCodePoints, bounds.textPerCodePoint * (16 * u.textPer16CodePoints + u.searchCodePoint + u.searchStep));
  // Every unit of text that takes NFC's slow path was paid for at its normalization point, before the work.
  check("complex text", w.complexUnits, 16 * u.complexTextPer16);
  check("search walk", w.searchSteps, u.searchStep);
  check("items", w.listItems, bounds.itemsPerUnit * (u.listItem + u.rollupRow + u.relationEdge));
  check("edges", w.edges, u.relationEdge + u.rollupRow);
  check("zone lookups", w.zoneLookups, u.zoneLookup);
  check("zone scan", w.zoneScan, bounds.scanPerLookup * w.zoneLookups);
  check("exact decimals", w.bigintDigits + w.powerMultiplies, bounds.decimalPerUnit * (u.nonIntegerAdd + u.exponentStep + u.arithmetic));
  check("sort", w.sortCompares, bounds.sortPerUnit * u.sortStep);
  return out;
}
