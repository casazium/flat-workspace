import { describe, expect, it } from "vitest";
import { FUEL_KINDS, type FuelKind } from "../eval/fuel.ts";
import { cellKey, evaluateInternal } from "../eval/evaluate.ts";
import { MAX_TEXT_CODE_POINTS } from "../eval/functions-text.ts";
import { isError } from "../eval/value.ts";
import { codePointLength, passesQuickCheck } from "../eval/unicode.ts";
import { WORK, resetWork } from "../eval/work.ts";
import { createZoneContext } from "../eval/zone.ts";
import { buildWorkload, denseZone, GENERATORS, longText, measure, missingCoverage, PASS_ONLY_KINDS, REQUIRED_COVERAGE, TEXT_SHAPES, WORK_BOUNDS, workViolations, type Measurement, type TextShape } from "./generators.ts";
import { BENCH_TEST_TIMEOUT_MS } from "../testing.ts";

const zeroUnits = () => Object.fromEntries(FUEL_KINDS.map((kind) => [kind, 0])) as Record<FuelKind, number>;
const zeroWork = () => Object.fromEntries(Object.keys(WORK).map((key) => [key, 0])) as typeof WORK;
// At the text cap, the shapes that take NFC's slow path or have the most work per code point.
const CAP_SHAPES: TextShape[] = ["latin", "syllables", "emoji", "distinct", "combining", "hangul", "scrambled", "deep", "excluded", "tamil", "hindi", "maybeMiss", "greekTail", "syllableTail"];

const GENERATOR_CHUNK = 10;
const yieldToRunner = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Each generator's result kind (a value, or its error code) in one pass. */
function resultKinds(size: number, shape: TextShape): Map<string, string> {
  const workload = buildWorkload(GENERATORS, size, shape);
  const result = evaluateInternal(
    { schema: workload.schema, definitions: workload.definitions, rows: workload.rows, readSet: { hash: "bench" }, principal: "member", clock: { nowUtcMs: Date.UTC(2024, 5, 1) }, zone: workload.zone, maxLanguageVersion: 1, budgets: { passFuel: Number.MAX_SAFE_INTEGER } },
    { cellFuel: Number.MAX_SAFE_INTEGER },
  );
  const kinds = new Map<string, string>();
  for (const [id, key] of workload.cells) {
    const cell = result.cells.get(key);
    if (cell === undefined || (cell.kind !== "value" && cell.kind !== "error")) kinds.set(id, cell?.kind ?? "none");
    else if (cell.kind === "error") kinds.set(id, `cell error ${cell.error}`);
    else kinds.set(id, isError(cell.value) ? `error ${cell.value.code}` : "value");
  }
  return kinds;
}

describe("adversarial generators and work counters", () => {
  describe("positive", () => {
    it("cover every registry function, operator, stored read, relation, literal and rollup kind", () => {
      expect(missingCoverage(GENERATORS)).toEqual([]);
      expect(new Set(GENERATORS.map((generator) => generator.id)).size).toBe(GENERATORS.length);
    });

    it("reach every charge kind except those charged only to the pass", () => {
      const seen = new Set<FuelKind>();
      // Latin reaches plain text; Hangul reaches the complex-text surcharge.
      for (const shape of ["latin", "hangul"] as const) for (const { units } of measure(GENERATORS, 32, shape).values()) for (const kind of FUEL_KINDS) if (units[kind] > 0) seen.add(kind);
      expect(FUEL_KINDS.filter((kind) => !seen.has(kind))).toEqual(PASS_ONLY_KINDS);
    });

    // 2,048 items reach the text cap (cut to 32,767 code points); 10,000 reach the List cap.
    for (const [size, shapes] of [[32, TEXT_SHAPES], [512, TEXT_SHAPES], [2048, CAP_SHAPES], [10_000, ["latin"]]] as const) {
      for (const shape of shapes) {
        it(`keeps every cell's work within a fixed multiple of its fuel: ${size} items, ${shape} text`, async () => {
          // A few generators at a time, yielding between them, so the test runner's worker can answer its messages: one
          // pass over every generator at 10,000 items held a CI worker past Vitest's 60-second RPC timeout. Each cell's
          // work is counted on its own, so splitting the pass doesn't change what is checked.
          const problems: string[] = [];
          let measuredCount = 0;
          for (let i = 0; i < GENERATORS.length; i += GENERATOR_CHUNK) {
            await yieldToRunner();
            const measured = measure(GENERATORS.slice(i, i + GENERATOR_CHUNK), size, shape);
            measuredCount += measured.size;
            problems.push(...[...measured].flatMap(([id, m]) => workViolations(m).map((problem) => `${id}: ${problem}`)));
          }
          expect(measuredCount).toBe(GENERATORS.length);
          expect(problems).toEqual([]);
          // Async now, so the default 20-second test timeout applies; a CI runner takes about 25 seconds here.
        }, 300_000);
      }
    }

    it("charges composed text with a stray mark by its decomposed length, so its work fits its charge closely", () => {
      const measured = [...measure(GENERATORS, 2048, "greekTail").values()];
      const work = measured.reduce((sum, m) => sum + m.work.complexUnits, 0);
      const paid = measured.reduce((sum, m) => sum + 16 * m.units.complexTextPer16, 0);
      // Four code points per unit: a charge by units alone would pay for a quarter of this work, and fail the bound.
      expect(work).toBeGreaterThan(0.9 * paid);
      expect(work).toBeLessThanOrEqual(paid);
    }, 60_000);

    it("builds cap-length text of exactly the cap in every shape, with plain shapes passing the quick check", () => {
      for (const shape of TEXT_SHAPES) {
        expect(codePointLength(longText(shape, 2048)), shape).toBe(MAX_TEXT_CODE_POINTS);
        expect(codePointLength(longText(shape, 10_000)), shape).toBe(MAX_TEXT_CODE_POINTS);
      }
      for (const shape of ["latin", "syllables", "cyrillic", "cjk", "emoji", "distinct", "tamil", "hindi", "maybeMiss"] as const) expect(passesQuickCheck(longText(shape, 2048)), shape).toBe(true);
      for (const shape of ["hangul", "combining", "scrambled", "deep", "excluded", "greekTail", "syllableTail"] as const) expect(passesQuickCheck(longText(shape, 2048)), shape).toBe(false);
    });

    it("gets the same kind of result from every generator at the cap as just under it, so no cap-length cell is an overflow", async () => {
      for (const shape of ["latin", "emoji", "greekTail"] as const) {
        const atCap = resultKinds(2048, shape);
        const under = resultKinds(2047, shape);
        expect([...atCap].filter(([id, kind]) => under.get(id) !== kind).map(([id, kind]) => `${shape} ${id}: ${under.get(id)} then ${kind}`)).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }, BENCH_TEST_TIMEOUT_MS);

    it("measures real work, so a bound of zero would fail", () => {
      const measured = [...measure(GENERATORS, 64, "hangul").values()];
      const total = (pick: (m: Measurement) => number) => measured.reduce((sum, m) => sum + pick(m), 0);
      expect(total((m) => m.work.textCodePoints)).toBeGreaterThan(10_000);
      expect(total((m) => m.work.listItems)).toBeGreaterThan(1_000);
      expect(total((m) => m.work.zoneLookups)).toBeGreaterThan(100);
      expect(total((m) => m.work.sortCompares)).toBeGreaterThan(100);
      expect(total((m) => m.work.complexUnits)).toBeGreaterThan(1_000);
      expect(total((m) => m.work.searchSteps)).toBeGreaterThan(100);
      expect(total((m) => m.work.powerMultiplies + m.work.bigintDigits)).toBeGreaterThan(100);
      const zeroBounds = { textPerCodePoint: 0, itemsPerUnit: 0, decimalPerUnit: 0, sortPerUnit: 0, scanPerLookup: 0 };
      expect(measured.filter((m) => workViolations(m, zeroBounds).length > 0).length).toBeGreaterThan(150);
    });
  });

  describe("negative", () => {
    it("reports a table that leaves something uncovered", () => {
      const withoutSearch = GENERATORS.filter((generator) => !generator.covers.includes("SEARCH"));
      expect(missingCoverage(withoutSearch)).toEqual(["SEARCH"]);
      expect(missingCoverage([], ["X", "Y"])).toEqual(["X", "Y"]);
    });

    it("reports each kind of work that outgrows its charge", () => {
      const units = { ...zeroUnits(), textPer16CodePoints: 1, complexTextPer16: 1, searchStep: 1, listItem: 10, sortStep: 25, relationEdge: 1, zoneLookup: 1, arithmetic: 1 };
      const work = { ...zeroWork(), textCodePoints: 16 * 17 + 1, complexUnits: 17, searchSteps: 2, listItems: 4 * 11 + 1, edges: 2, zoneLookups: 2, zoneScan: 77, bigintDigits: 33, sortCompares: 101 };
      const problems = workViolations({ units, work }).map((problem) => problem.split(":")[0]);
      expect(problems).toEqual(["text", "complex text", "search walk", "items", "edges", "zone lookups", "zone scan", "exact decimals", "sort"]);
      // One less of each is within its bound.
      const within = { ...work, textCodePoints: 16 * 17, complexUnits: 16, searchSteps: 1, listItems: 4 * 11, edges: 1, zoneLookups: 1, zoneScan: 38, bigintDigits: 32, sortCompares: 100 };
      expect(workViolations({ units, work: within })).toEqual([]);
    });

    it("rejects the dense zone if it breaks the zone rules", () => {
      expect(() => createZoneContext(denseZone(32_768), 0)).not.toThrow();
      expect(() => createZoneContext(denseZone(32_769), 0)).toThrow(RangeError);
    });
  });

  describe("edge cases", () => {
    it("holds with nothing to walk: no items, and text of length zero", () => {
      const problems = [...measure(GENERATORS, 0, "latin")].flatMap(([id, m]) => workViolations(m).map((problem) => `${id}: ${problem}`));
      expect(problems).toEqual([]);
    });

    // Units count only paid charges, so a charge made after its work shows up here as unpaid work.
    it("holds for cells aborted by a small cell budget, so no work runs ahead of its charge", () => {
      for (const [cellFuel, shape] of [[50, "combining"], [300, "scrambled"], [5_000, "combining"], [100_000, "deep"], [100_000, "anagrams"]] as const) {
        const measured = measure(GENERATORS, 512, shape, cellFuel);
        const problems = [...measured].flatMap(([id, m]) => workViolations(m).map((problem) => `${id}: ${problem}`));
        expect(problems).toEqual([]);
        // A rollup over 512 rows stops reading them once its fuel is gone.
        expect(measured.get("rollup sum of decimals")!.work.edges).toBeLessThan(cellFuel);
      }
    });

    it("counts each cell's own work, not per-pass setup", () => {
      resetWork();
      buildWorkload(GENERATORS, 8, "latin");
      expect(WORK.textCodePoints).toBe(0);
      const once = measure([GENERATORS.find((generator) => generator.id === "text literal")!], 64, "latin").get("text literal")!;
      // The 2,000-character literal is normalized once per pass, outside the cell, so the cell walks only LEN's input.
      expect(once.work.textCodePoints).toBeLessThan(WORK_BOUNDS.textPerCodePoint * 16 * once.units.textPer16CodePoints);
      expect(REQUIRED_COVERAGE).toContain("literal");
    });
  });
});
