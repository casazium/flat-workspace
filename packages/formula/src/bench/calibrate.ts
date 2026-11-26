import type { FormulaDefinition, Property } from "@workspace/schema";
import { cellKey, evaluateInternal, type CellKey, type EvaluateInput, type EvaluationState } from "../eval/evaluate.ts";
import { FUEL_KINDS, FUEL_V1, type FuelCosts, type FuelKind } from "../eval/fuel.ts";
import { buildWorkload, GENERATORS, propertyId, TEXT_SHAPES, type Generator, type TextShape } from "./generators.ts";

/**
 * Fuel calibration (design: evaluator plan, PR 9). Each cost kind is priced by direct measurement: pairs of formulas
 * that differ only in that kind's units, run through the real evaluator. The time difference over the unit difference,
 * after taking out kinds already priced, is the kind's nanoseconds per unit; each kind's price is its worst pair.
 * (Fitting whole-cell timings was tried first and failed: work kinds come bundled in fixed ratios, so every fit
 * misattributed some kind's time to another.) Whole-formula acceptance timing then checks the derived table end to end.
 * Pure apart from the clock it is given, so Node and the browser runners share it.
 */

export type Units = Readonly<Record<FuelKind, number>>;

/**
 * One formula, timed: its fuel units and nanoseconds per cell, from several samples; `checked`, the edges per cell the
 * subtracted pass's dirty check visits; and `aborted`, the share of its cells that ran out of fuel or were left for a
 * later pass.
 */
export type Sample = { id: string; size: number; shape: TextShape; copies: number; units: Units; ns: number[]; checked: number; aborted: number };

/**
 * `cellFuel` defaults to unlimited, so a measurement pair is never cut short; acceptance passes the candidate budget
 * and `allowAbort`, since its exhaust formulas are built to abort. Every other sample with an aborted cell is refused.
 */
export type SampleOptions = { targetMs?: number; reps?: number; maxWork?: number; copies?: number; cellFuel?: number; costs?: FuelCosts; allowAbort?: boolean };

const zeroUnits = (): Record<FuelKind, number> => Object.fromEntries(FUEL_KINDS.map((kind) => [kind, 0])) as Record<FuelKind, number>;
const UNLIMITED = Number.MAX_SAFE_INTEGER;

/**
 * Sets one formula up for timing. Its cells are recomputed by an incremental pass (a definition revision bump for a
 * formula, its relation marked dirty for a rollup), and a pass with nothing to recompute is subtracted, so per-pass
 * setup drops out. That pass also dirty-checks the measured cells, so a measured time is short by the edges that check
 * visits: `checked` counts them, to add back. `copies` identical rows (or `maxWork` divided by the size) give each pass
 * enough cells to time. Units are counted on the first recompute; `time` then repeats passes on a clock.
 */
function prepare(generator: Generator, size: number, shape: TextShape, options: SampleOptions) {
  const { maxWork = 200_000, cellFuel = UNLIMITED } = options;
  const copies = options.copies ?? Math.max(1, Math.min(256, Math.floor(maxWork / (size + 1))));
  const workload = buildWorkload([generator], size, shape, copies, true);
  const measured = propertyId(generator.measured ?? "g0");
  const rows = Array.from({ length: copies }, (_, i) => (copies === 1 ? "r" : `r${i}`));
  let rev = 0;
  const definitions = () => {
    const out = new Map<string, FormulaDefinition>(workload.definitions);
    const current = out.get(measured);
    if (current !== undefined) out.set(measured, { ...current, rev });
    return out;
  };
  const base: Omit<EvaluateInput, "definitions"> = {
    schema: workload.schema,
    rows: workload.rows,
    readSet: { hash: "calibration" },
    principal: "member",
    clock: { nowUtcMs: Date.UTC(2024, 5, 1) },
    zone: workload.zone,
    maxLanguageVersion: 1,
    // A pass is never cut short: every copy is evaluated in every pass.
    budgets: { passFuel: UNLIMITED },
  };
  const internal = (units?: Map<CellKey, Units>) => ({ cellFuel, ...(options.costs === undefined ? {} : { costs: options.costs }), ...(units === undefined ? {} : { units }) });
  let state: EvaluationState = evaluateInternal({ ...base, definitions: definitions() }, internal()).state;
  const rollup = workload.schema.databases.flatMap((database) => database.properties).find((property): property is Extract<Property, { type: "rollup" }> => property.id === measured && property.type === "rollup");
  const dirty = rollup === undefined ? [] : rows.map((rowId) => ({ rowId, propertyId: rollup.relationPropertyId }));
  const recompute = (units?: Map<CellKey, Units>) => {
    rev++;
    const result = evaluateInternal({ ...base, definitions: definitions(), previous: state, dirty }, internal(units));
    state = result.state;
    return result;
  };
  const idle = (checkVisits?: { count: number }) => {
    state = evaluateInternal({ ...base, definitions: definitions(), previous: state, dirty: [] }, { ...internal(), ...(checkVisits === undefined ? {} : { checkVisits }) }).state;
  };

  // Units of one recompute pass, per copy: every cell it evaluates.
  const units = new Map<CellKey, Units>();
  const first = recompute(units);
  const total = zeroUnits();
  for (const cell of units.values()) for (const kind of FUEL_KINDS) total[kind] += cell[kind];
  for (const kind of FUEL_KINDS) total[kind] /= copies;
  let aborted = 0;
  for (const row of rows) {
    const cell = first.cells.get(cellKey(row, measured));
    if (cell === undefined || cell.kind === "calculating" || (cell.kind === "error" && cell.reason === "fuel")) aborted++;
  }
  if (aborted > 0 && options.allowAbort !== true) throw new RangeError(`${generator.id}: ${aborted} of ${copies} cells didn't finish`);
  const visits = { count: 0, property: measured };
  idle(visits);

  const time = (clock: () => number, targetMs: number, reps: number): number[] => {
    const ns: number[] = [];
    for (let rep = 0; rep < reps; rep++) {
      let busy = 0;
      let quiet = 0;
      let passes = 0;
      while (busy < targetMs || passes < 3) {
        let start = clock();
        recompute();
        busy += clock() - start;
        start = clock();
        idle();
        quiet += clock() - start;
        passes++;
      }
      // Not clamped: a difference lost in noise shows as such, and pricing refuses it rather than hiding it.
      ns.push(((busy - quiet) * 1e6) / passes / copies);
    }
    return ns;
  };
  return { copies, units: total as Units, checked: visits.count / copies, aborted: aborted / copies, time };
}

/** One formula's units, `checked` and `aborted`, without timing it. */
export function unitsOf(generator: Generator, size: number, shape: TextShape, options: SampleOptions = {}): Omit<Sample, "ns"> {
  const { copies, units, checked, aborted } = prepare(generator, size, shape, { copies: 1, ...options });
  return { id: generator.id, size, shape, copies, units, checked, aborted };
}

/** Times one formula: passes repeat until each of `reps` samples takes at least `targetMs`. */
export function sampleGenerator(generator: Generator, size: number, shape: TextShape, clock: () => number, options: SampleOptions = {}): Sample {
  const { targetMs = 100, reps = 5 } = options;
  const { copies, units, checked, aborted, time } = prepare(generator, size, shape, options);
  return { id: generator.id, size, shape, copies, units, ns: time(clock, targetMs, reps), checked, aborted };
}

/** The nearest-rank percentile of some numbers. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new RangeError("no values");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

// ---- Measurement pairs. ----

const r = (name: string) => `[#${propertyId(name)}]`;
const repeat = (expression: string, times: number) => Array.from({ length: times }, () => expression).join(";");
const cps = (from: number, count: number) => String.fromCodePoint(...Array.from({ length: count }, (_, i) => from + i));

/**
 * One measurement for a kind: formula `a` against baseline `b` (a lone `1` when absent, nothing at all when null), on
 * a workload of `size` items in `shape` text with `copies` rows, or a rollup property (`measured`) against nothing.
 * `bShape` runs the baseline on other text of the same length. The two should differ only in `kind`, kinds priced
 * before it, and `folds`: kinds that can't be separated from it here, whose time it takes on (so its price errs high).
 */
export type MicroSpec = { kind: FuelKind; id: string; a?: string; b?: string | null; bShape?: TextShape; measured?: string; folds?: readonly FuelKind[]; size: number; shape: TextShape; copies: number };

/** Kinds in the order they are priced: each pair subtracts only kinds before its own. */
export const PRICE_ORDER: readonly FuelKind[] = [
  "cell",
  "node",
  "propertyRead",
  "arithmetic",
  "comparison",
  "transcendental",
  "wholePowerDigit",
  "dateField",
  "exponentStep",
  "listItem",
  "nonIntegerAdd",
  "sortStep",
  "textPer16CodePoints",
  "complexTextPer16",
  "searchStep",
  "searchCodePoint",
  "zoneLookup",
  "relationEdge",
  "rollupRow",
];

const TEXT_FUNCTIONS = ["UPPER", "LOWER", "PROPER", "TRIM", "LEN", "CONCATENATE", "T", "VALUE"];
/**
 * Text that passes the NFC quick check, every shape at the cap of 32,767 code points: plain Latin and the slowest of the
 * rest. Emoji is twice the UTF-16 units; `maybeMiss` makes every second code point take the composition lookup.
 */
const PASSING: readonly [TextShape, number][] = [["latin", 2048], ["syllables", 2048], ["cyrillic", 2048], ["cjk", 2048], ["emoji", 2048], ["distinct", 2048], ["tamil", 2048], ["hindi", 2048], ["maybeMiss", 2048]];
/**
 * Text that fails it when read, so the read takes the slow path. All but `greekTail` are NFC-changing text that passes
 * after the read; `greekTail` fails at every normalization. Each is priced against Latin of the same length, so the
 * difference beyond the read errs high. `syllableTail` isn't here: once read it is plain Hangul, whose difference from
 * Latin would land on this kind. Acceptance runs it.
 */
const FAILING: readonly TextShape[] = ["hangul", "combining", "scrambled", "deep", "excluded", "greekTail"];
const textPairs = (kind: FuelKind, shape: TextShape, size: number, bShape?: TextShape): MicroSpec[] => [
  ...TEXT_FUNCTIONS.map((name): MicroSpec => ({ kind, id: `${name} of ${shape}`, a: `${name}(${r("t")})`, size, shape, copies: 32, ...(bShape === undefined ? {} : { b: `${name}(${r("t")})`, bShape }) })),
  { kind, id: `compare ${shape}`, a: `${r("t")}=${r("t")}`, size, shape, copies: 32, ...(bShape === undefined ? {} : { b: `${r("t")}=${r("t")}`, bShape }) },
  { kind, id: `read ${shape}`, a: `ISBLANK(${r("t")})`, size, shape, copies: 32, ...(bShape === undefined ? {} : { b: `ISBLANK(${r("t")})`, bShape }) },
];
/** A thousand distinct ideographs from a block the `distinct` text never uses: no slice can match, none is a candidate. */
const DISTINCT_NEEDLE = cps(0x9000, 1000);

export const MICRO_SPECS: readonly MicroSpec[] = [
  { kind: "cell", id: "a lone cell", a: "1", b: null, folds: ["node"], size: 0, shape: "latin", copies: 4096 },
  { kind: "node", id: "255 logical nodes", a: `AND(${repeat("TRUE", 255)})`, b: "AND(TRUE)", size: 0, shape: "latin", copies: 512 },
  { kind: "propertyRead", id: "255 property reads", a: `AND(${repeat(r("n"), 255)})`, b: `AND(${repeat("TRUE", 255)})`, size: 0, shape: "latin", copies: 512 },
  { kind: "arithmetic", id: "999 additions", a: Array.from({ length: 1000 }, () => "1").join("+"), size: 0, shape: "latin", copies: 128 },
  // Whole quotients, so SUM adds no decimals: decimal additions are priced later.
  { kind: "arithmetic", id: "255 divisions", a: `SUM(${repeat("9/3", 255)})`, b: `SUM(${repeat("9", 255)})`, size: 0, shape: "latin", copies: 128 },
  { kind: "comparison", id: "255 comparisons", a: `AND(${repeat("2>1", 255)})`, b: `AND(${repeat("TRUE", 255)})`, size: 0, shape: "latin", copies: 256 },
  // Wrapped in comparisons inside AND, not summed: a SUM of non-integers would add decimals, which are priced later.
  { kind: "transcendental", id: "255 EXP", a: `AND(${repeat("EXP(1.5)>0", 255)})`, b: `AND(${repeat("1.5>0", 255)})`, size: 0, shape: "latin", copies: 64 },
  { kind: "transcendental", id: "255 LN", a: `AND(${repeat("LN(7.5)>0", 255)})`, b: `AND(${repeat("7.5>0", 255)})`, size: 0, shape: "latin", copies: 64 },
  { kind: "transcendental", id: "255 real powers", a: `AND(${repeat("POWER(2;0.5)>0", 255)})`, b: `AND(${repeat("2>0", 255)})`, size: 0, shape: "latin", copies: 64 },
  { kind: "wholePowerDigit", id: "255 whole powers", a: `AND(${repeat("1.0001^1000000>0", 255)})`, b: `AND(${repeat("1.0001>0", 255)})`, size: 0, shape: "latin", copies: 64 },
  { kind: "dateField", id: "255 DAY(DATE())", a: `SUM(${repeat("DAY(DATE(2024;2;29))", 255)})`, b: `SUM(${repeat("29", 255)})`, size: 0, shape: "latin", copies: 64 },
  { kind: "exponentStep", id: "255 widest MOD", a: `AND(${repeat("MOD(1E300;3E-300)>=0", 255)})`, b: `AND(${repeat("MOD(10;3)>=0", 255)})`, size: 0, shape: "latin", copies: 16 },
  { kind: "listItem", id: "walk 10,000 numbers", a: `ISBLANK(${r("nums")})`, b: "ISBLANK(1)", size: 10_000, shape: "latin", copies: 32 },
  { kind: "listItem", id: "COUNT 10,000", a: `COUNT(${r("nums")})`, b: "COUNT(1)", size: 10_000, shape: "latin", copies: 32 },
  { kind: "listItem", id: "MIN of 10,000 decimals", a: `MIN(${r("nums")})`, b: "MIN(1)", size: 10_000, shape: "latin", copies: 32 },
  { kind: "listItem", id: "compare two 10,000-item Lists", a: `${r("nums")}=${r("nums")}`, b: "1=1", size: 10_000, shape: "latin", copies: 32 },
  { kind: "nonIntegerAdd", id: "SUM of 10,000 decimals", a: `SUM(${r("nums")})`, b: `COUNT(${r("nums")})`, size: 10_000, shape: "latin", copies: 32 },
  // Shuffled decimals. 4,095 has the fewest charged steps per comparison; 40,000 is about the most `cellFuel` sorts.
  { kind: "sortStep", id: "MEDIAN of 4,095", a: `MEDIAN(${r("nums")})`, b: `COUNT(${r("nums")})`, size: 4095, shape: "latin", copies: 32 },
  { kind: "sortStep", id: "MEDIAN of 10,000", a: `MEDIAN(${r("nums")})`, b: `COUNT(${r("nums")})`, size: 10_000, shape: "latin", copies: 32 },
  { kind: "sortStep", id: "MEDIAN of 40,000", a: `MEDIAN(${repeat(r("nums"), 4)})`, b: `COUNT(${repeat(r("nums"), 4)})`, size: 10_000, shape: "latin", copies: 2 },
  // Every text shape that passes the quick check prices plain text: its price is the slowest of them.
  ...PASSING.flatMap(([shape, size]) => textPairs("textPer16CodePoints", shape, size)),
  // Every shape that fails it, against Latin of the same length, so text fuel cancels and only the surcharge differs.
  ...FAILING.flatMap((shape) => textPairs("complexTextPer16", shape, 2048, "latin")),
  // No match and no candidate: the window walks the whole text. `deep` folds to four code points each, and `distinct`
  // holds the largest balance map.
  ...(["latin", "syllables", "emoji", "deep"] as const).map((shape): MicroSpec => ({ kind: "searchStep", id: `SEARCH no match in ${shape}`, a: `IFERROR(SEARCH("zz";${r("t")});0)`, b: `IFERROR(LEN(${r("t")});0)`, size: 2048, shape, copies: 32 })),
  { kind: "searchStep", id: "SEARCH a distinct needle", a: `IFERROR(SEARCH("${DISTINCT_NEEDLE}";${r("t")});0)`, b: `IFERROR(LEN(${r("t")});0)`, size: 2048, shape: "distinct", copies: 32 },
  // "cbacba…" holds "bac", "acb" and "cba" everywhere but never "abc": every slice is a candidate, none a match.
  { kind: "searchCodePoint", id: "SEARCH an anagram-dense 32,768", a: `IFERROR(SEARCH("abc";${r("t")});0)`, b: `IFERROR(LEN(${r("t")});0)`, size: 2048, shape: "anagrams", copies: 32 },
  { kind: "searchCodePoint", id: "SEARCH anagram-dense syllables", a: `IFERROR(SEARCH("${String.fromCodePoint(0xb2e4, 0xb098, 0xac00)}";${r("t")});0)`, b: `IFERROR(LEN(${r("t")});0)`, size: 2048, shape: "syllableAnagrams", copies: 32 },
  { kind: "zoneLookup", id: "MIN of 10,000 Dates", a: `MIN(${r("days")})`, b: `COUNT(${r("days")})`, size: 10_000, shape: "latin", copies: 32 },
  // DateTimes as text would also price zone lookups, but its time is mostly formatting text, which plain-text pricing at
  // its slowest shape over-subtracts; acceptance times it instead.
  { kind: "relationEdge", id: "read 10,000 blank-titled edges", a: `ISBLANK(${r("slink")})`, b: "ISBLANK(1)", size: 10_000, shape: "latin", copies: 32 },
  { kind: "rollupRow", id: "roll up 10,000 blank rows", measured: "rstubs", size: 10_000, shape: "latin", copies: 32 },
];

export type MicroResult = { spec: MicroSpec; a: Sample; b: Sample | null; ns: number };

/** The generators a pair times: `a`, and its baseline, or null when it has none. */
export function pairGenerators(spec: MicroSpec): { a: Generator; b: Generator | null } {
  const a: Generator = spec.measured !== undefined ? { id: spec.id, covers: [], measured: spec.measured } : { id: spec.id, covers: [], source: spec.a! };
  const b: Generator | null = spec.measured !== undefined || spec.b === null ? null : { id: spec.id, covers: [], source: spec.b ?? "1" };
  return { a, b };
}

/** A pair's units at its full size, as a measurement must have recorded them. */
export function pairUnits(spec: MicroSpec): { a: Omit<Sample, "ns">; b: Omit<Sample, "ns"> | null } {
  const { a, b } = pairGenerators(spec);
  return { a: unitsOf(a, spec.size, spec.shape), b: b === null ? null : unitsOf(b, spec.size, spec.bShape ?? spec.shape) };
}

/**
 * Prices every kind from its pairs, in `PRICE_ORDER`. A pair's price is its median time difference, plus the edge
 * checks its subtracted passes made, less the units of kinds already priced, over its unit difference in its own kind;
 * a kind's price is its worst pair. A pair whose formulas differ in a kind not yet priced, other than one it folds, is
 * a mistake in the pair, and a pair whose price isn't positive is lost in noise: both are refused.
 */
export function priceKinds(results: readonly MicroResult[], edgeCheck: readonly number[]): Record<FuelKind, number> {
  const ns = zeroUnits();
  ns.edgeCheck = percentile(edgeCheck, 50);
  if (!(ns.edgeCheck > 0)) throw new RangeError(`the edge check's time ${ns.edgeCheck} isn't positive`);
  const priced = new Set<FuelKind>(["edgeCheck"]);
  for (const kind of PRICE_ORDER) {
    const mine = results.filter((result) => result.spec.kind === kind);
    if (mine.length === 0) throw new RangeError(`no measurement prices ${kind}`);
    let worst = -Infinity;
    for (const result of mine) {
      const ua = result.a.units;
      const ub = result.b?.units ?? zeroUnits();
      const own = ua[kind] - ub[kind];
      if (!(own > 0)) throw new RangeError(`${result.spec.id}: no units of ${kind} between its formulas`);
      // Add back the edge checks the subtracted pass made, which cancelled that much of the measured work.
      let rest = result.ns + (result.a.checked - (result.b?.checked ?? 0)) * ns.edgeCheck;
      for (const other of FUEL_KINDS) {
        if (other === kind || result.spec.folds?.includes(other)) continue;
        const delta = ua[other] - ub[other];
        if (delta === 0) continue;
        if (!priced.has(other)) throw new RangeError(`${result.spec.id}: its formulas also differ in ${other}, which isn't priced yet`);
        rest -= delta * ns[other];
      }
      const price = rest / own;
      if (!(price > 0)) throw new RangeError(`${result.spec.id}: its price ${price} isn't positive`);
      worst = Math.max(worst, price);
    }
    ns[kind] = worst;
    priced.add(kind);
  }
  return ns;
}

/** Pairs whose time difference is within three times the spread of their samples: recorded, as weak evidence. */
export function noisyPairs(results: readonly MicroResult[]): string[] {
  const spread = (sample: Sample | null) => (sample === null ? 0 : Math.max(...sample.ns) - Math.min(...sample.ns));
  return results.filter((result) => Math.abs(result.ns) < 3 * (spread(result.a) + spread(result.b))).map((result) => result.spec.id);
}

/** Times every pair on this clock. `progress` is told after each pair. */
export function runMicro(clock: () => number, specs: readonly MicroSpec[] = MICRO_SPECS, options: { targetMs?: number; reps?: number; progress?: (done: number, total: number, id: string) => void } = {}): { results: MicroResult[]; edgeCheck: number[] } {
  // Each sample runs at least 100 ms, and the median of 7 is taken, so a cheap pair's difference stands out of the noise.
  const { targetMs = 100, reps = 7 } = options;
  const results: MicroResult[] = [];
  for (const spec of specs) {
    const generators = pairGenerators(spec);
    const a = sampleGenerator(generators.a, spec.size, spec.shape, clock, { targetMs, reps, copies: spec.copies });
    const b = generators.b === null ? null : sampleGenerator(generators.b, spec.size, spec.bShape ?? spec.shape, clock, { targetMs, reps, copies: spec.copies });
    results.push({ spec, a, b, ns: percentile(a.ns, 50) - (b === null ? 0 : percentile(b.ns, 50)) });
    options.progress?.(results.length, specs.length, spec.id);
  }
  return { results, edgeCheck: sampleEdgeCheck(clock, { targetMs, reps }) };
}

// ---- The derivation. ----

/** The anchor: one `listItem` is the unit every other cost is measured in. */
export const ANCHOR: FuelKind = "listItem";

export type EngineFit = { engine: string; reference: boolean; throttled: boolean; ns: Record<FuelKind, number> };
export type Derivation = { costs: Record<FuelKind, number>; nsPerUnit: number; cellFuel: number; passFuel: number; ratios: Record<string, Record<FuelKind, number>> };
/** The product owner chose 100 ms per cell (2026-11-25): at 50 ms, a 10,000-row decimal SUM rollup used over half. */
export const TARGETS = Object.freeze({ cellMs: 100, passMs: 2000 });

/**
 * Integer costs from per-engine fits. In each reference engine a kind's ratio is its nanoseconds over the anchor's;
 * its cost is the ceiling of the highest ratio, and at least 1. T, the time of one unit, is the largest throttled
 * nanoseconds per unit of cost over all kinds, and the budgets are the time targets divided by T. An override replaces
 * a derived cost, as a recorded product-owner decision.
 */
export function derive(fits: readonly EngineFit[], overrides: Partial<Record<FuelKind, number>> = {}): Derivation {
  const references = fits.filter((fit) => fit.reference);
  const throttled = fits.filter((fit) => fit.throttled);
  if (references.length === 0) throw new RangeError("no reference engine");
  if (throttled.length !== 1) throw new RangeError("exactly one throttled engine sets T");
  const ratios: Record<string, Record<FuelKind, number>> = {};
  for (const fit of fits) {
    const anchor = fit.ns[ANCHOR];
    if (!(anchor > 0) || !Number.isFinite(anchor)) throw new RangeError(`${fit.engine}: the anchor kind has no positive time`);
    for (const kind of FUEL_KINDS) if (!Number.isFinite(fit.ns[kind]) || fit.ns[kind] < 0) throw new RangeError(`${fit.engine}: ${kind} has no valid time`);
    ratios[fit.engine] = Object.fromEntries(FUEL_KINDS.map((kind) => [kind, fit.ns[kind] / anchor])) as Record<FuelKind, number>;
  }
  const costs = Object.fromEntries(
    FUEL_KINDS.map((kind) => {
      const highest = Math.max(...references.map((fit) => ratios[fit.engine]![kind]));
      // A ratio within a millionth above a whole number is that number, not the next.
      return [kind, Math.max(1, Math.ceil(highest - 1e-6))];
    }),
  ) as Record<FuelKind, number>;
  for (const [kind, cost] of Object.entries(overrides) as [FuelKind, number][]) {
    if (!FUEL_KINDS.includes(kind) || !Number.isSafeInteger(cost) || cost < 1) throw new RangeError(`bad override for ${kind}`);
    costs[kind] = cost;
  }
  const reference = throttled[0]!;
  const nsPerUnit = Math.max(...FUEL_KINDS.map((kind) => reference.ns[kind] / costs[kind]));
  return {
    costs,
    nsPerUnit,
    cellFuel: Math.floor((TARGETS.cellMs * 1e6) / nsPerUnit),
    passFuel: Math.floor((TARGETS.passMs * 1e6) / nsPerUnit),
    ratios,
  };
}

// ---- The dirty check. ----

/**
 * The dirty check's cost per edge visit, for `edgeCheck`, which no cell can reach: a pass with nothing to recompute
 * over rows whose formula reads a relation of `edges` targets, against the same rows with no targets.
 */
export function sampleEdgeCheck(clock: () => number, options: { edges?: number; copies?: number; targetMs?: number; reps?: number } = {}): number[] {
  const { edges = 512, copies = 128, targetMs = 100, reps = 5 } = options;
  const generator: Generator = { id: "edge check", covers: [], source: `[#${propertyId("link")}]` };
  const quietPass = (size: number) => {
    const workload = buildWorkload([generator], size, "latin", copies, true);
    const base: EvaluateInput = { schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "calibration" }, principal: "member", clock: { nowUtcMs: Date.UTC(2024, 5, 1) }, zone: workload.zone, maxLanguageVersion: 1, budgets: { passFuel: UNLIMITED } };
    let state = evaluateInternal(base, { cellFuel: UNLIMITED }).state;
    return () => {
      state = evaluateInternal({ ...base, previous: state, dirty: [] }, { cellFuel: UNLIMITED }).state;
    };
  };
  const wide = quietPass(edges);
  const none = quietPass(0);
  const out: number[] = [];
  for (let rep = 0; rep < reps; rep++) {
    let busy = 0;
    let quiet = 0;
    let passes = 0;
    while (busy < targetMs || passes < 3) {
      let start = clock();
      wide();
      busy += clock() - start;
      start = clock();
      none();
      quiet += clock() - start;
      passes++;
    }
    out.push(((busy - quiet) * 1e6) / passes / (copies * edges));
  }
  return out;
}

// ---- Acceptance. ----

/**
 * The formulas built to exhaust `cellFuel`, or to be the slowest the source limits allow (255 arguments to SUM). Each
 * names the kind it spends most on, apart from its nodes, and the workload that makes it worst; `aborts` means it must
 * run out of fuel there. Acceptance times each on every text shape, and each must finish within 150 ms at p95 on the throttled profile.
 */
export type Exhaust = Generator & { kind: FuelKind; size: number; shape: TextShape; aborts: boolean };
const exhaust = (kind: FuelKind, id: string, source: string, size: number, shape: TextShape, aborts: boolean): Exhaust => ({ id, covers: [kind], source, kind, size, shape, aborts });

export const EXHAUST: readonly Exhaust[] = [
  exhaust("textPer16CodePoints", "exhaust text", `SUM(${repeat(`LEN(UPPER(${r("t")}))`, 255)})`, 2048, "distinct", true),
  // Composed Greek with a final mark fails at every normalization; sorted marks pass after their first.
  exhaust("complexTextPer16", "exhaust complex text", `SUM(${repeat(`LEN(UPPER(${r("t")}))`, 255)})`, 2048, "greekTail", true),
  exhaust("searchStep", "exhaust search walk", `SUM(${repeat(`IFERROR(SEARCH("zz";${r("t")});0)`, 255)})`, 2048, "latin", true),
  exhaust("searchCodePoint", "exhaust search", `SUM(${repeat(`IFERROR(SEARCH("abc";${r("t")});0)`, 255)})`, 2048, "anagrams", true),
  exhaust("listItem", "exhaust list items", `SUM(${repeat(`COUNT(${r("nums")})`, 255)})`, 10_000, "latin", true),
  exhaust("textPer16CodePoints", "exhaust list text", `SUM(${repeat(`COUNTA(${r("labels")})`, 255)})`, 10_000, "latin", true),
  exhaust("sortStep", "exhaust MEDIAN", `SUM(${repeat(`MEDIAN(${repeat(r("nums"), 4)})`, 63)})`, 10_000, "latin", true),
  exhaust("textPer16CodePoints", "exhaust list comparison", `SUM(${repeat(`IF(${r("labels")}=${r("labels")};1;0)`, 127)})`, 10_000, "latin", true),
  exhaust("zoneLookup", "exhaust zone lookups", `SUM(${repeat(`YEAR(MIN(${r("days")}))`, 255)})`, 10_000, "latin", true),
  // Each inner SUM pays for its List and then adds it, so the additions aren't cut off by the Lists' charge.
  exhaust("nonIntegerAdd", "exhaust decimal sums", `SUM(${repeat(`SUM(${r("nums")})`, 255)})`, 10_000, "latin", true),
  exhaust("exponentStep", "exhaust exponent steps", `SUM(${repeat("MOD(1E300;3E-300)", 255)})`, 0, "latin", false),
  exhaust("transcendental", "exhaust transcendental", `SUM(${repeat("EXP(1.5)+LN(7.5)", 255)})`, 0, "latin", false),
  exhaust("wholePowerDigit", "exhaust whole powers", `SUM(${repeat("1.0001^1000000", 255)})`, 0, "latin", false),
  exhaust("textPer16CodePoints", "exhaust relations", `SUM(${repeat(`LEN(${r("blink")})`, 64)})`, 10_000, "latin", true),
  exhaust("relationEdge", "exhaust relation edges", `SUM(${repeat(`ISBLANK(${r("slink")})`, 255)})`, 10_000, "latin", true),
  exhaust("textPer16CodePoints", "exhaust stored text", `SUM(${repeat(`ISBLANK(${r("t")})`, 255)})`, 2048, "latin", true),
  exhaust("arithmetic", "exhaust arithmetic", Array.from({ length: 1000 }, () => "1").join("+"), 0, "latin", false),
  exhaust("comparison", "exhaust comparison", `SUM(${repeat("IF(2>1;1;0)", 255)})`, 0, "latin", false),
  exhaust("dateField", "exhaust date fields", `SUM(${repeat("DAY(DATE(2024;2;29))", 255)})`, 0, "latin", false),
];

/** Kinds no formula can spend most of its fuel on: every cell, node and read comes with other work. */
export const NO_EXHAUST: readonly FuelKind[] = ["cell", "node", "propertyRead", "rollupRow", "edgeCheck"];

export type RunConfig = { size: number; shape: TextShape };
export type AcceptanceRun = RunConfig & { generator: Generator };

/**
 * What acceptance times: every calibration generator at the text cap in Hangul syllables and at the List cap (the grid's
 * first-argument-only variants skipped), and every exhaust formula on every text shape at the text cap and at the List cap.
 */
export function acceptancePlan(): AcceptanceRun[] {
  const generators = GENERATORS.filter((generator) => !/,S\)$/.test(generator.id));
  const out: AcceptanceRun[] = [];
  for (const config of [{ size: 2048, shape: "syllables" }, { size: 10_000, shape: "latin" }] as const) for (const generator of generators) out.push({ ...config, generator });
  for (const generator of EXHAUST) {
    for (const shape of TEXT_SHAPES) out.push({ size: 2048, shape, generator });
    out.push({ size: 10_000, shape: "latin", generator });
  }
  return out;
}

export type AcceptanceCell = { id: string; size: number; shape: TextShape; ms: number; fuel: number; aborted: boolean };

/** The fuel a cell's units cost under a table. */
export const fuelOf = (units: Units, costs: FuelCosts) => FUEL_KINDS.reduce((sum, kind) => sum + units[kind] * costs[kind], 0);

/**
 * Per-cell p95 milliseconds, and paid fuel, of every planned run under a candidate table, on this clock, with the
 * subtracted pass's edge checks added back at `edgeCheckNs` each.
 */
export function acceptanceTimes(clock: () => number, costs: FuelCosts, cellFuel: number, edgeCheckNs: number, plan: readonly AcceptanceRun[] = acceptancePlan(), progress?: (done: number, total: number) => void): AcceptanceCell[] {
  const out: AcceptanceCell[] = [];
  for (const { generator, size, shape } of plan) {
    // At most a few copies: an exhausting cell takes up to 100 ms, and a sample needs only 30 ms.
    const sample = sampleGenerator(generator, size, shape, clock, { targetMs: 30, reps: 3, maxWork: 4 * (size + 1), cellFuel, costs, allowAbort: true });
    out.push({ id: generator.id, size, shape, ms: (percentile(sample.ns, 95) + sample.checked * edgeCheckNs) / 1e6, fuel: fuelOf(sample.units, costs), aborted: sample.aborted > 0 });
    progress?.(out.length, plan.length);
  }
  return out;
}

/** The acceptance limit: the 100 ms target plus half. */
export const ACCEPTANCE_MS = 150;

/** A hash of a cost table and its budgets, so committed acceptance times are tied to the table they were taken under. */
export function tableHash(table: { costs: FuelCosts; cellFuel: number; passFuel: number }): string {
  const text = JSON.stringify([FUEL_KINDS.map((kind) => [kind, table.costs[kind]]), table.cellFuel, table.passFuel]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

// ---- The committed measurements. ----

type StoredSample = { units: Partial<Record<FuelKind, number>>; ns: number[]; copies: number; checked: number } | null;
export type CalibrationFile = {
  engines: { engine: string; edgeCheck: number[]; results: { id: string; kind: FuelKind; ns: number; a: StoredSample; b: StoredSample }[] }[];
};

/** The engines' roles: Chromium and WebKit set the ratios, throttled Chromium sets T, Node is only recorded. */
export const ROLES = Object.freeze({ reference: ["chromium", "webkit"], throttled: "chromium-4x" });

/**
 * The table the committed measurements give: what `fuel-costs.v1.json` must hold. Every role's engine must appear
 * once, with every pair exactly once, and each pair's difference is recomputed from its samples.
 */
export function deriveFromMeasurements(file: CalibrationFile): Derivation {
  const names = file.engines.map((engine) => engine.engine);
  if (new Set(names).size !== names.length) throw new RangeError("an engine appears twice");
  for (const role of [...ROLES.reference, ROLES.throttled]) if (!names.includes(role)) throw new RangeError(`missing engine ${role}`);
  const sample = (stored: StoredSample, id: string): Sample | null =>
    stored === null ? null : { id, size: 0, shape: "latin", copies: stored.copies, units: { ...zeroUnits(), ...stored.units }, ns: stored.ns, checked: stored.checked, aborted: 0 };
  const fits = file.engines
    .filter((engine) => ROLES.reference.includes(engine.engine) || engine.engine === ROLES.throttled)
    .map((engine): EngineFit => {
      const ids = engine.results.map((result) => result.id);
      if (new Set(ids).size !== ids.length) throw new RangeError(`${engine.engine}: a pair appears twice`);
      for (const spec of MICRO_SPECS) if (!ids.includes(spec.id)) throw new RangeError(`${engine.engine}: missing measurement ${spec.id}`);
      // The pairs are looked up by id, so the folds the derivation needs come from the code, not the file.
      const results = engine.results.map((result): MicroResult => {
        const spec = MICRO_SPECS.find((candidate) => candidate.id === result.id);
        if (spec === undefined || spec.kind !== result.kind) throw new RangeError(`unknown measurement ${result.id}`);
        const a = sample(result.a, result.id)!;
        const b = sample(result.b, result.id);
        const ns = percentile(a.ns, 50) - (b === null ? 0 : percentile(b.ns, 50));
        if (Math.abs(ns - result.ns) > 1e-9 * Math.max(1, Math.abs(ns))) throw new RangeError(`${engine.engine}: ${result.id} records ${result.ns}, but its samples give ${ns}`);
        return { spec, a, b, ns };
      });
      return { engine: engine.engine, reference: ROLES.reference.includes(engine.engine), throttled: engine.engine === ROLES.throttled, ns: priceKinds(results, engine.edgeCheck) };
    });
  return derive(fits);
}
