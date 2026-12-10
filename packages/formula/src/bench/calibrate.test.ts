import { describe, expect, it } from "vitest";
import { FUEL_KINDS, FUEL_V1, type FuelKind } from "../eval/fuel.ts";
import { parseFormula } from "../parser.ts";
import {
  ACCEPTANCE_MS,
  acceptancePlan,
  acceptanceTimes,
  ANCHOR,
  derive,
  EXHAUST,
  fuelOf,
  MICRO_SPECS,
  NO_EXHAUST,
  noisyPairs,
  pairUnits,
  percentile,
  priceKinds,
  PRICE_ORDER,
  runMicro,
  sampleEdgeCheck,
  sampleGenerator,
  tableHash,
  unitsOf,
  type EngineFit,
  type MicroResult,
  type Sample,
  type Units,
} from "./calibrate.ts";
import { GENERATORS, measure, TEXT_SHAPES } from "./generators.ts";
import { BENCH_TEST_TIMEOUT_MS } from "../testing.ts";

const units = (partial: Partial<Record<FuelKind, number>>): Units => ({ ...(Object.fromEntries(FUEL_KINDS.map((kind) => [kind, 0])) as Record<FuelKind, number>), ...partial });
const nsOf = (partial: Partial<Record<FuelKind, number>>) => units(partial) as Record<FuelKind, number>;
const predict = (u: Units, ns: Record<FuelKind, number>) => FUEL_KINDS.reduce((sum, kind) => sum + u[kind] * ns[kind], 0);
const sample = (u: Units, ns = 0): Sample => ({ id: "s", size: 0, shape: "latin", copies: 1, units: u, ns: [ns], checked: 0, aborted: 0 });
const result = (kind: FuelKind, a: Partial<Record<FuelKind, number>>, b: Partial<Record<FuelKind, number>> | null, ns: number, id: string = kind): MicroResult => ({
  spec: { kind, id, size: 0, shape: "latin", copies: 1 },
  a: sample(units(a)),
  b: b === null ? null : sample(units(b)),
  ns,
});
/** Results for every kind in order, each its own units only, priced at `price` per unit. */
const simple = (price: (kind: FuelKind) => number) => PRICE_ORDER.map((kind) => result(kind, { [kind]: 100 }, null, 100 * price(kind)));

const fit = (engine: string, ns: Partial<Record<FuelKind, number>>, flags: Partial<EngineFit> = {}): EngineFit => ({ engine, reference: true, throttled: false, ns: nsOf({ ...Object.fromEntries(FUEL_KINDS.map((kind) => [kind, 10])), ...ns }), ...flags });

/** A clock whose passes take `busy` and then `quiet` milliseconds, in the order the timing loops read it. */
const pacedClock = (busy: number, quiet: number) => {
  let now = 0;
  let call = 0;
  const steps = [0, busy, 0, quiet];
  return () => (now += steps[call++ % 4]!);
};

describe("fuel calibration", () => {
  describe("positive", () => {
    it("recovers known prices exactly from every real measurement pair, at its full size", async () => {
      // Prices that differ by kind, so a pair that mixed kinds wrongly would give a wrong answer.
      const truth = nsOf(Object.fromEntries(FUEL_KINDS.map((kind, i) => [kind, 3 + 7 * i])));
      const results: MicroResult[] = [];
      for (const spec of MICRO_SPECS) {
        // Lets the test runner's worker answer its messages during this long check.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const { a, b } = pairUnits(spec);
        // The subtracted pass's edge checks cancel that much of the measured time, as in a real run.
        const checks = (x: Omit<Sample, "ns">) => x.checked * truth.edgeCheck;
        results.push({ spec, a: { ...a, ns: [0] }, b: b === null ? null : { ...b, ns: [0] }, ns: predict(a.units, truth) - checks(a) - (b === null ? 0 : predict(b.units, truth) - checks(b)) });
      }
      const ns = priceKinds(results, [truth.edgeCheck]);
      // A lone cell can't be separated from its one node, so the cell's price takes that node's time on; the rollup pair,
      // which has no baseline, takes out its cell at that price, though a rollup has no node.
      const rollup = pairUnits(MICRO_SPECS.find((spec) => spec.kind === "rollupRow")!).a.units;
      const expected = { ...truth, cell: truth.cell + truth.node, rollupRow: truth.rollupRow - truth.node / rollup.rollupRow };
      for (const kind of FUEL_KINDS) expect([kind, ns[kind]]).toEqual([kind, expect.closeTo(expected[kind], 6)]);
    }, BENCH_TEST_TIMEOUT_MS);

    it("prices each kind from its worst pair, after taking out kinds priced before it", () => {
      const results = [
        ...simple(() => 1),
        result("listItem", { listItem: 100, cell: 1 }, { cell: 1 }, 900, "slow walk"),
        result("textPer16CodePoints", { textPer16CodePoints: 10, listItem: 20 }, null, 20 + 10 * 50, "text with items"),
      ];
      const ns = priceKinds(results, [7, 5, 9]);
      expect(ns.listItem).toBe(9);
      // The 20 list items are taken out at their new price of 9 each, leaving (520 - 180) / 10.
      expect(ns.textPer16CodePoints).toBe(34);
      expect(ns.edgeCheck).toBe(7);
    });

    it("derives whole costs relative to the anchor, then the time of a unit and both budgets", () => {
      const fits = [fit("chromium", { listItem: 10, node: 25, transcendental: 1000 }), fit("webkit", { listItem: 10, node: 31, transcendental: 800 }), fit("chromium-4x", { listItem: 40, node: 100, transcendental: 4000 }, { reference: false, throttled: true })];
      const d = derive(fits);
      expect(d.costs[ANCHOR]).toBe(1);
      expect(d.costs.node).toBe(4);
      expect(d.costs.transcendental).toBe(100);
      expect(d.nsPerUnit).toBe(40);
      expect(d.cellFuel).toBe(Math.floor(100e6 / 40));
      expect(d.passFuel).toBe(Math.floor(2e9 / 40));
    });

    it("gives every exhaust formula the kind it spends most on, apart from nodes, and aborts the ones meant to", () => {
      for (const generator of EXHAUST) {
        const { units, aborted } = unitsOf(generator, generator.size, generator.shape, { cellFuel: FUEL_V1.cellFuel, allowAbort: true });
        const spend = (kind: FuelKind) => units[kind] * FUEL_V1.costs[kind];
        const top = FUEL_KINDS.filter((kind) => kind !== "node").sort((x, y) => spend(y) - spend(x))[0];
        expect([generator.id, top, aborted > 0]).toEqual([generator.id, generator.kind, generator.aborts]);
      }
      // Every kind a cell can spend most on has one.
      const covered = new Set(EXHAUST.map((generator) => generator.kind));
      expect(FUEL_KINDS.filter((kind) => !covered.has(kind) && !NO_EXHAUST.includes(kind))).toEqual([]);
    }, 60_000);

    it("plans every generator at both caps and every exhaust formula on every text shape", () => {
      const plan = acceptancePlan();
      const generators = GENERATORS.filter((generator) => !/,S\)$/.test(generator.id)).length;
      expect(plan).toHaveLength(2 * generators + EXHAUST.length * (TEXT_SHAPES.length + 1));
      for (const generator of EXHAUST) for (const shape of TEXT_SHAPES) expect(plan.some((run) => run.generator === generator && run.shape === shape)).toBe(true);
      expect(new Set(plan.map((run) => `${run.generator.id} ${run.size} ${run.shape}`)).size).toBe(plan.length);
      expect(ACCEPTANCE_MS).toBe(150);
    });

    it("times acceptance runs with their paid fuel, adding back the checked edges", () => {
      const run = { generator: EXHAUST.find((generator) => generator.id === "exhaust relation edges")!, size: 8, shape: "latin" as const };
      const [cell] = acceptanceTimes(pacedClock(2, 1), FUEL_V1.costs, 100, 1e6, [run]);
      const units = unitsOf(run.generator, run.size, run.shape, { cellFuel: 100, allowAbort: true });
      expect(cell).toMatchObject({ id: run.generator.id, size: 8, shape: "latin", fuel: fuelOf(units.units, FUEL_V1.costs), aborted: true });
      // A pass takes 1 ms more than its quiet pass, shared by its 4 copies, plus 1 ms for each of the 8 edges checked.
      expect(units.checked).toBe(8);
      expect(cell!.ms).toBeCloseTo(1 / 4 + 8, 6);
    });

    it("builds measurement pairs and exhaust formulas that parse within the source limits", () => {
      for (const spec of MICRO_SPECS) for (const source of [spec.a, spec.b]) if (typeof source === "string") expect(parseFormula(source).ok, `${spec.id}: ${source.slice(0, 40)}`).toBe(true);
      for (const generator of EXHAUST) expect(parseFormula(generator.source!).ok, generator.id).toBe(true);
      expect(new Set(MICRO_SPECS.map((spec) => spec.kind))).toEqual(new Set(PRICE_ORDER));
    });

    it("samples a formula's units and time, units matching the work-counter measurement", () => {
      const generator = GENERATORS.find((g) => g.id === "SUM of decimals")!;
      const s = sampleGenerator(generator, 16, "latin", pacedClock(3, 1), { targetMs: 2, reps: 3, copies: 2 });
      // Each pass is 2 ms over its quiet pass, shared by 2 copies.
      expect(s.ns).toEqual([1e6, 1e6, 1e6]);
      expect(s.aborted).toBe(0);
      const direct = measure([generator], 16, "latin").get(generator.id)!;
      expect(s.units.nonIntegerAdd).toBe(direct.units.nonIntegerAdd);
    });

    it("samples a rollup by marking its own relation dirty, and counts the edges the subtracted pass checks", () => {
      let now = 0;
      const s = sampleGenerator({ id: "rstubs", covers: [], measured: "rstubs" }, 16, "latin", () => (now += 0.5), { targetMs: 2, reps: 2, copies: 2 });
      expect(s.copies).toBe(2);
      expect(s.units.rollupRow).toBe(16);
      expect(s.checked).toBe(16);
      // A formula reading one relation three times is checked once: 16 edges, not 48.
      const thrice = sampleGenerator({ id: "thrice", covers: [], source: `LEN([#${"p_slink".padEnd(24, "x")}])+LEN([#${"p_slink".padEnd(24, "x")}])+LEN([#${"p_slink".padEnd(24, "x")}])` }, 16, "latin", () => (now += 0.5), { targetMs: 2, reps: 1, copies: 1 });
      expect(thrice.units.relationEdge).toBe(48);
      expect(thrice.checked).toBe(16);
    });

    it("times every pair and the edge check on one clock", () => {
      const specs = MICRO_SPECS.filter((spec) => spec.size === 0).slice(0, 2);
      const run = runMicro(pacedClock(2, 1), specs, { targetMs: 1, reps: 2 });
      expect(run.results.map((result) => result.spec.id)).toEqual(specs.map((spec) => spec.id));
      for (const result of run.results) expect(result.ns).toBeCloseTo((1e6 / result.spec.copies) * (result.b === null ? 1 : 0), 3);
      expect(run.edgeCheck).toEqual([1e6 / (128 * 512), 1e6 / (128 * 512)]);
    });

    it("lists pairs whose difference is within three times their spread", () => {
      const steady = { ...result("node", { node: 10 }, null, 100), a: { ...sample(units({ node: 10 })), ns: [99, 100, 101] } };
      const shaky = { ...result("arithmetic", { arithmetic: 10 }, null, 10, "shaky"), a: { ...sample(units({ arithmetic: 10 })), ns: [0, 10, 30] } };
      expect(noisyPairs([steady, shaky])).toEqual(["shaky"]);
    });

    it("takes nearest-rank percentiles", () => {
      expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
      expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
    });
  });

  describe("negative", () => {
    it("refuses a pair whose formulas differ in a kind not yet priced", () => {
      const results = [...simple(() => 1).filter((r) => r.spec.kind !== "node"), result("node", { node: 10, textPer16CodePoints: 1 }, null, 50)];
      expect(() => priceKinds(results, [1])).toThrow(/textPer16CodePoints, which isn't priced yet/);
    });

    it("refuses a kind with no pair, and a pair with no units of its own kind", () => {
      expect(() => priceKinds(simple(() => 1).filter((r) => r.spec.kind !== "rollupRow"), [1])).toThrow(/no measurement prices rollupRow/);
      const flat = simple(() => 1).map((r) => (r.spec.kind === "comparison" ? result("comparison", { comparison: 5 }, { comparison: 5 }, 0) : r));
      expect(() => priceKinds(flat, [1])).toThrow(/no units of comparison/);
    });

    it("refuses a derivation without a reference engine, with the wrong number of throttled engines, or with bad times", () => {
      expect(() => derive([fit("x", {}, { reference: false, throttled: true })])).toThrow(RangeError);
      expect(() => derive([fit("a", {})])).toThrow(RangeError);
      expect(() => derive([fit("a", {}), fit("b", {}, { throttled: true }), fit("c", {}, { throttled: true })])).toThrow(RangeError);
      expect(() => derive([fit("a", { listItem: 0 }), fit("b", {}, { throttled: true })])).toThrow(RangeError);
      expect(() => derive([fit("a", { node: Number.NaN }), fit("b", {}, { throttled: true })])).toThrow(RangeError);
      expect(() => derive([fit("a", {}), fit("b", {}, { throttled: true })], { node: 0 })).toThrow(RangeError);
      expect(() => derive([fit("a", {}), fit("b", {}, { throttled: true })], { ["nope" as FuelKind]: 2 })).toThrow(RangeError);
    });

    it("refuses a pair whose price isn't positive, rather than clamping it", () => {
      const results = simple(() => 1).map((r) => (r.spec.kind === "dateField" ? result("dateField", { dateField: 10 }, null, -5, "faster") : r));
      expect(() => priceKinds(results, [1])).toThrow(/faster: its price -0.5 isn't positive/);
      const zero = simple(() => 1).map((r) => (r.spec.kind === "dateField" ? result("dateField", { dateField: 10 }, null, 0, "even") : r));
      expect(() => priceKinds(zero, [1])).toThrow(/even: its price 0 isn't positive/);
      expect(() => priceKinds(simple(() => 1), [0, -1, 0])).toThrow(/edge check/);
    });

    it("refuses a measurement whose cells run out of fuel, unless acceptance allows it", () => {
      const generator = EXHAUST.find((g) => g.id === "exhaust stored text")!;
      expect(() => sampleGenerator(generator, 64, "latin", pacedClock(1, 0), { targetMs: 1, reps: 1, cellFuel: 50 })).toThrow(/didn't finish/);
      expect(sampleGenerator(generator, 64, "latin", pacedClock(1, 0), { targetMs: 1, reps: 1, cellFuel: 50, allowAbort: true }).aborted).toBe(1);
      // With no limit given, the same formula finishes.
      expect(unitsOf(generator, 64, "latin").aborted).toBe(0);
    });

    it("rejects an empty percentile", () => {
      expect(() => percentile([], 50)).toThrow(RangeError);
    });
  });

  describe("edge cases", () => {
    it("keeps a sample slower in its quiet pass as a negative time, and floors a tiny cost at 1 only in the derivation", () => {
      const s = sampleGenerator(GENERATORS.find((g) => g.id === "SUM of decimals")!, 4, "latin", pacedClock(1, 3), { targetMs: 1, reps: 1, copies: 1 });
      expect(s.ns).toEqual([-2e6]);
      const d = derive([fit("a", { listItem: 10, dateField: 0.1 }), fit("b", { listItem: 10 }, { reference: false, throttled: true })]);
      expect(d.costs.dateField).toBe(1);
    });

    it("hashes a table so any change to a cost or budget changes it", () => {
      const hash = tableHash(FUEL_V1);
      expect(hash).toMatch(/^[0-9a-f]{8}$/);
      expect(tableHash({ ...FUEL_V1 })).toBe(hash);
      expect(tableHash({ ...FUEL_V1, cellFuel: FUEL_V1.cellFuel + 1 })).not.toBe(hash);
      expect(tableHash({ ...FUEL_V1, costs: { ...FUEL_V1.costs, sortStep: FUEL_V1.costs.sortStep + 1 } })).not.toBe(hash);
    });

    it("samples the edge check over a single edge", () => {
      expect(sampleEdgeCheck(pacedClock(2, 1), { edges: 1, copies: 1, targetMs: 1, reps: 1 })).toEqual([1e6]);
    });

    it("rounds a ratio that is a whole number to itself, not the next", () => {
      const d = derive([fit("a", { listItem: 3, node: 6.000000001 }), fit("b", { listItem: 3, node: 6 }, { reference: false, throttled: true })]);
      expect(d.costs.node).toBe(2);
    });

    it("takes a kind's cost from whichever reference engine is slowest at it, and applies a recorded override", () => {
      const d = derive([fit("a", { listItem: 10, comparison: 10 }), fit("b", { listItem: 10, comparison: 50 }), fit("c", { listItem: 10 }, { reference: false, throttled: true })], { transcendental: 7 });
      expect(d.costs.comparison).toBe(5);
      expect(d.costs.transcendental).toBe(7);
    });

    it("prices the edge check at the median of its samples", () => {
      expect(priceKinds(simple(() => 2), [9, 1, 5]).edgeCheck).toBe(5);
    });
  });
});
