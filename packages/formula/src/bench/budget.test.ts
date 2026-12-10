import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cellKey, evaluate } from "../eval/evaluate.ts";
import { FUEL_V1 } from "../eval/fuel.ts";
import type { Cell } from "../eval/value.ts";
import { ACCEPTANCE_MS, acceptancePlan, deriveFromMeasurements, EXHAUST, fuelOf, MICRO_SPECS, pairUnits, percentile, ROLES, tableHash, unitsOf, type AcceptanceCell, type CalibrationFile } from "./calibrate.ts";
import { buildWorkload, propertyId, type Generator, type TextShape } from "./generators.ts";
import { BENCH_TEST_TIMEOUT_MS } from "../testing.ts";

/** The frozen version 1 table against its measurements and its targets (decision 0011). */

const measurements = JSON.parse(readFileSync(new URL("../../fixtures/fuel-calibration.json", import.meta.url), "utf8")) as CalibrationFile;
type AcceptanceFile = { engine: string; throttle: number; tableHash: string; cells: AcceptanceCell[] };
const acceptance = JSON.parse(readFileSync(new URL("../../fixtures/fuel-acceptance.json", import.meta.url), "utf8")) as AcceptanceFile;
const r = (name: string) => `[#${propertyId(name)}]`;

/** One formula or rollup on the main row, evaluated under the frozen table. */
function cellOf(generator: Generator, size: number, shape: TextShape): Cell {
  const workload = buildWorkload([generator], size, shape, 1, true);
  const result = evaluate({ schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "budget" }, principal: "member", clock: { nowUtcMs: 0 }, zone: workload.zone, maxLanguageVersion: 1 });
  return result.cells.get(cellKey("r", propertyId(generator.measured ?? "g0")))!;
}
const cellFuel = (cell: Cell) => (cell.kind === "value" || cell.kind === "error" ? cell.fuel : Number.NaN);

/** Heavy but ordinary formulas, each held to a quarter of `cellFuel`. */
const REALISTIC: [string, Generator, number, TextShape, number][] = [
  ["a 10,000-row SUM rollup over decimals", { id: "sum", covers: [], measured: "rsum" }, 10_000, "latin", 0.25],
  ["a 10,000-row showAll rollup", { id: "showAll", covers: [], measured: "labels" }, 10_000, "latin", 0.25],
  ["a 10,000-row showAll rollup of Hangul titles", { id: "showAll", covers: [], measured: "labels" }, 10_000, "syllables", 0.25],
  ["a 10,000-row showAll rollup of Cyrillic titles", { id: "showAll", covers: [], measured: "labels" }, 10_000, "cyrillic", 0.25],
  ["a 10,000-row showAll rollup of Tamil titles", { id: "showAll", covers: [], measured: "labels" }, 10_000, "tamil", 0.25],
  ["a 10,000-row showAll rollup of Hindi titles", { id: "showAll", covers: [], measured: "labels" }, 10_000, "hindi", 0.25],
  ["MEDIAN of a 10,000-row rollup", { id: "median", covers: [], source: `MEDIAN(${r("nums")})` }, 10_000, "latin", 0.25],
  ["a 10,000-row count rollup", { id: "count", covers: [], measured: "rcount" }, 10_000, "latin", 0.25],
  ["text functions three deep on cap-length text", { id: "text", covers: [], source: `UPPER(LOWER(TRIM(${r("t")})))` }, 2048, "latin", 0.25],
  ["text functions three deep on cap-length Hangul", { id: "text", covers: [], source: `UPPER(LOWER(TRIM(${r("t")})))` }, 2048, "syllables", 0.25],
  ["text functions three deep on cap-length Tamil", { id: "text", covers: [], source: `UPPER(LOWER(TRIM(${r("t")})))` }, 2048, "tamil", 0.25],
  ["SEARCH in cap-length text", { id: "search", covers: [], source: `IFERROR(SEARCH("zz";${r("t")});0)` }, 2048, "latin", 0.25],
];
/**
 * Recorded, not held to a quarter (decision 0011): SEARCH walks two or three decomposed code points per Hangul syllable,
 * and an emoji is two UTF-16 units. Each is held to the share recorded at the freeze, which leaves the cell budget room.
 */
const RECORDED: [string, Generator, number, TextShape, number][] = [
  ["SEARCH in cap-length Hangul", { id: "search", covers: [], source: `IFERROR(SEARCH("zz";${r("t")});0)` }, 2048, "syllables", 0.5],
  ["a 10,000-row showAll rollup of emoji titles", { id: "showAll", covers: [], measured: "labels" }, 10_000, "emoji", 0.35],
];
/** Lets the test runner's worker answer its messages during a long check. */
const yieldToRunner = () => new Promise((resolve) => setTimeout(resolve, 0));
const sameUnits = (x: Record<string, number>, y: Record<string, number | undefined>) => Object.keys(x).every((kind) => x[kind] === (y[kind] ?? 0));

describe("the frozen fuel table", () => {
  describe("positive", () => {
    it("is what the committed measurements give, so no cost was edited by hand", () => {
      const derived = deriveFromMeasurements(measurements);
      expect({ costs: derived.costs, cellFuel: derived.cellFuel, passFuel: derived.passFuel }).toStrictEqual({ costs: FUEL_V1.costs, cellFuel: FUEL_V1.cellFuel, passFuel: FUEL_V1.passFuel });
    });

    it("was measured on the code as it is: every pair's units and checked edges match what it charges now", async () => {
      const stale: string[] = [];
      for (const spec of MICRO_SPECS) {
        await yieldToRunner();
        const now = pairUnits(spec);
        for (const engine of measurements.engines) {
          const stored = engine.results.find((result) => result.id === spec.id);
          if (stored === undefined) continue;
          const sideOk = (side: typeof now.a | null, recorded: (typeof stored)["a"]) => (side === null ? recorded === null : recorded !== null && sameUnits(side.units, recorded.units) && side.checked === recorded.checked);
          if (!sideOk(now.a, stored.a) || !sideOk(now.b, stored.b)) stale.push(`${engine.engine}: ${spec.id}`);
        }
      }
      expect(stale).toEqual([]);
    }, BENCH_TEST_TIMEOUT_MS);

    it("was accepted under this table: every planned cell is recorded, within 150 ms on the throttled profile", () => {
      expect(acceptance).toMatchObject({ engine: ROLES.throttled, throttle: 4, tableHash: tableHash(FUEL_V1) });
      const recorded = new Map(acceptance.cells.map((cell) => [`${cell.id} ${cell.size} ${cell.shape}`, cell]));
      const plan = acceptancePlan();
      expect(plan.filter((run) => !recorded.has(`${run.generator.id} ${run.size} ${run.shape}`)).map((run) => run.generator.id)).toEqual([]);
      expect(acceptance.cells.filter((cell) => !(cell.ms <= ACCEPTANCE_MS))).toEqual([]);
      expect(acceptance.cells.length).toBe(plan.length);
    });

    it("recorded acceptance fuel that the code still charges: every exhaust formula and every fifth generator", async () => {
      const plan = acceptancePlan();
      const generators = new Set(plan.filter((run) => !EXHAUST.includes(run.generator as never)).map((run) => run.generator.id));
      const sampled = new Set([...generators].filter((_, i) => i % 5 === 0));
      const stale: string[] = [];
      for (const run of plan) {
        if (!EXHAUST.includes(run.generator as never) && !sampled.has(run.generator.id)) continue;
        await yieldToRunner();
        const cell = acceptance.cells.find((recorded) => recorded.id === run.generator.id && recorded.size === run.size && recorded.shape === run.shape)!;
        const { units, aborted } = unitsOf(run.generator, run.size, run.shape, { cellFuel: FUEL_V1.cellFuel, allowAbort: true });
        if (fuelOf(units, FUEL_V1.costs) !== cell.fuel || (aborted > 0) !== cell.aborted) stale.push(`${run.generator.id} ${run.size} ${run.shape}`);
      }
      expect(stale).toEqual([]);
    }, 300_000);

    for (const [label, generator, size, shape, share] of [...REALISTIC, ...RECORDED]) {
      it(`leaves room for ${label}`, () => {
        const cell = cellOf(generator, size, shape);
        expect(cell.kind).not.toBe("calculating");
        expect(cell).not.toMatchObject({ reason: "fuel" });
        expect(cellFuel(cell)).toBeLessThanOrEqual(share * FUEL_V1.cellFuel);
      });
    }

    it("runs a cold pass over 10,000 rows of ordinary formulas well inside the pass budget", () => {
      const generators: Generator[] = ["ROUND(", "UPPER(", "LEN("].map((name, i) => ({ id: `g${i}`, covers: [], source: name === "ROUND(" ? `ROUND(${r("n")}*3;2)` : `${name}${r("u")})` }));
      const workload = buildWorkload(generators, 16, "latin", 10_000, true);
      const result = evaluate({ schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "budget" }, principal: "member", clock: { nowUtcMs: 0 }, zone: workload.zone, maxLanguageVersion: 1 });
      const cells = [...result.cells.values()];
      expect(cells.filter((cell) => cell.kind === "calculating")).toHaveLength(0);
      const total = cells.reduce((sum, cell) => sum + (Number.isFinite(cellFuel(cell)) ? cellFuel(cell) : 0), 0);
      expect(cells.length).toBeGreaterThanOrEqual(30_000);
      expect(total).toBeLessThan(FUEL_V1.passFuel);
    });
  });

  describe("negative", () => {
    it("still stops a formula built to exhaust it", () => {
      const cell = cellOf(EXHAUST.find((generator) => generator.id === "exhaust text")!, 2047, "syllables");
      expect(cell).toMatchObject({ kind: "error", error: "#NUM!", reason: "fuel" });
      expect(cellFuel(cell)).toBeGreaterThan(FUEL_V1.cellFuel);
    });

    it("no longer reproduces from the measurements if a sample is changed", () => {
      const copy = structuredClone(measurements);
      const chromium = copy.engines.find((engine) => engine.engine === "chromium")!;
      const pair = chromium.results.find((result) => result.kind === "transcendental")!;
      pair.a!.ns = pair.a!.ns.map((ns) => ns * 3);
      pair.ns = percentile(pair.a!.ns, 50) - percentile(pair.b!.ns, 50);
      expect(deriveFromMeasurements(copy).costs.transcendental).not.toBe(FUEL_V1.costs.transcendental);
    });

    it("refuses a recorded difference its samples don't give", () => {
      const copy = structuredClone(measurements);
      copy.engines[0]!.results[0]!.ns += 1;
      expect(() => deriveFromMeasurements(copy)).toThrow(/but its samples give/);
    });

    it("refuses a missing pair, a pair twice, a missing engine and an engine twice", () => {
      const missing = structuredClone(measurements);
      const webkit = missing.engines.find((engine) => engine.engine === "webkit")!;
      webkit.results = webkit.results.filter((result) => result.id !== MICRO_SPECS[5]!.id);
      expect(() => deriveFromMeasurements(missing)).toThrow(/webkit: missing measurement/);
      const twice = structuredClone(measurements);
      twice.engines[0]!.results.push(twice.engines[0]!.results[0]!);
      expect(() => deriveFromMeasurements(twice)).toThrow(/appears twice/);
      const noEngine = structuredClone(measurements);
      noEngine.engines = noEngine.engines.filter((engine) => engine.engine !== "webkit");
      expect(() => deriveFromMeasurements(noEngine)).toThrow(/missing engine webkit/);
      const engineTwice = structuredClone(measurements);
      engineTwice.engines.push(engineTwice.engines[0]!);
      expect(() => deriveFromMeasurements(engineTwice)).toThrow(/an engine appears twice/);
    });

    it("notices stale acceptance: a recorded cell over the limit, or under another table", () => {
      expect(tableHash({ ...FUEL_V1, cellFuel: FUEL_V1.cellFuel - 1 })).not.toBe(acceptance.tableHash);
      expect([...acceptance.cells, { ...acceptance.cells[0]!, ms: ACCEPTANCE_MS + 0.001 }].filter((cell) => !(cell.ms <= ACCEPTANCE_MS))).toHaveLength(1);
    });
  });

  describe("edge cases", () => {
    it("holds text functions three deep on cap-length text that reads as complex to its recorded share, and stops composed Greek", () => {
      // Recorded in decision 0011, not held to a quarter: each takes the slow path when read (and syllables with a final
      // jamo compose then), so later normalizations are plain.
      for (const [shape, share] of [["combining", 0.1], ["scrambled", 0.13], ["syllableTail", 0.18]] as const) {
        const cell = cellOf({ id: shape, covers: [], source: `UPPER(LOWER(TRIM(${r("t")})))` }, 2048, shape);
        expect(cell.kind, shape).toBe("value");
        expect(cellFuel(cell), shape).toBeLessThanOrEqual(share * FUEL_V1.cellFuel);
      }
      // NFC text that fails at every normalization: Yoruba tone marks on a precomposed vowel, and a mark after a mark.
      const staying = (unit: string, generator: Generator, size: number, property: string, value: (raw: unknown) => unknown) => {
        const workload = buildWorkload([generator], size, "latin", 1, true);
        const rows = { ...workload.rows, getValue: (row: string, p: string) => (p === propertyId(property) ? value(workload.rows.getValue(row, p)) : workload.rows.getValue(row, p)) };
        const result = evaluate({ schema: workload.schema, definitions: workload.definitions, rows: rows as typeof workload.rows, readSet: { hash: "budget" }, principal: "member", clock: { nowUtcMs: 0 }, zone: workload.zone, maxLanguageVersion: 1 });
        return result.cells.get(cellKey("r", propertyId(generator.measured ?? "g0")))!;
      };
      for (const [unit, deepShare, showShare] of [["\u1eb9\u0301", 0.58, 0.61], ["x\u0316\u0301", 0.41, 0.7]] as const) {
        const long = unit.repeat(Math.floor(32_767 / [...unit].length));
        const deep = staying(unit, { id: "deep", covers: [], source: `UPPER(LOWER(TRIM(${r("t")})))` }, 2048, "t", () => long);
        expect(deep.kind, unit).toBe("value");
        expect(cellFuel(deep), unit).toBeLessThanOrEqual(deepShare * FUEL_V1.cellFuel);
        expect(cellFuel(deep), unit).toBeGreaterThan(0.3 * FUEL_V1.cellFuel);
        const titles = staying(unit, { id: "show", covers: [], measured: "labels" }, 10_000, "label", (raw) => (typeof raw === "string" ? `${unit.repeat(5)}${raw.slice(-4)}` : raw));
        expect(titles.kind, unit).toBe("value");
        expect(cellFuel(titles), unit).toBeLessThanOrEqual(showShare * FUEL_V1.cellFuel);
      }
      // Composed Greek with a final mark fails at every normalization, four code points per unit: it runs out of fuel.
      expect(cellOf({ id: "greek", covers: [], source: `UPPER(LOWER(TRIM(${r("t")})))` }, 2048, "greekTail")).toMatchObject({ kind: "error", reason: "fuel" });
    });

    it("charges precomposed Hangul, Tamil, Hindi and undecided Maybes like plain text, and decomposed text far more", () => {
      const len = (shape: TextShape) => cellFuel(cellOf({ id: shape, covers: [], source: `LEN(${r("t")})` }, 2048, shape));
      for (const shape of ["syllables", "tamil", "hindi"] as const) expect(len(shape), shape).toBe(len("latin"));
      // `maybeMiss` has supplementary code points, so more units than Latin; it still takes no slow path.
      for (const shape of ["syllables", "tamil", "hindi", "maybeMiss"] as const) expect(unitsOf({ id: shape, covers: [], source: `LEN(UPPER(${r("t")}))` }, 2048, shape).units.complexTextPer16, shape).toBe(0);
      expect(unitsOf({ id: "greekTail", covers: [], source: `LEN(${r("t")})` }, 2048, "greekTail").units.complexTextPer16).toBe(2 * 8192);
      expect(len("scrambled")).toBeGreaterThan(2 * len("latin"));
    });

    it("runs a 10,000-row Hangul workspace pass inside the pass budget", () => {
      const workload = buildWorkload([{ id: "c", covers: [], source: `COUNTA(${r("labels")})` }], 10_000, "syllables", 1, false);
      const result = evaluate({ schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "budget" }, principal: "member", clock: { nowUtcMs: 0 }, zone: workload.zone, maxLanguageVersion: 1 });
      expect([...result.cells.values()].filter((cell) => cell.kind === "calculating")).toHaveLength(0);
    });

    it("refuses measurements naming a pair the code doesn't have", () => {
      const copy = structuredClone(measurements);
      copy.engines[0]!.results.push({ ...copy.engines[0]!.results[0]!, id: "no such pair" });
      expect(() => deriveFromMeasurements(copy)).toThrow(/unknown measurement no such pair/);
    });
  });
});
