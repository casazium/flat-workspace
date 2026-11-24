import { describe, expect, it } from "vitest";
import { FUEL_KINDS, type FuelKind } from "../eval/fuel.ts";
import { WORK, resetWork } from "../eval/work.ts";
import { createZoneContext } from "../eval/zone.ts";
import { buildWorkload, denseZone, GENERATORS, measure, missingCoverage, PASS_ONLY_KINDS, REQUIRED_COVERAGE, WORK_BOUNDS, workViolations, type Measurement, type TextShape } from "./generators.ts";

const zeroUnits = () => Object.fromEntries(FUEL_KINDS.map((kind) => [kind, 0])) as Record<FuelKind, number>;
const zeroWork = () => ({ ...WORK, textCodePoints: 0, listItems: 0, edges: 0, bigintDigits: 0, powerMultiplies: 0, zoneLookups: 0, zoneScan: 0, sortCompares: 0 });
const SHAPES: TextShape[] = ["latin", "combining", "hangul"];

describe("adversarial generators and work counters", () => {
  describe("positive", () => {
    it("cover every registry function, operator, stored read, relation, literal and rollup kind", () => {
      expect(missingCoverage(GENERATORS)).toEqual([]);
      expect(new Set(GENERATORS.map((generator) => generator.id)).size).toBe(GENERATORS.length);
    });

    it("reach every charge kind except those charged only to the pass", () => {
      const seen = new Set<FuelKind>();
      for (const { units } of measure(GENERATORS, 32, "latin").values()) for (const kind of FUEL_KINDS) if (units[kind] > 0) seen.add(kind);
      expect(FUEL_KINDS.filter((kind) => !seen.has(kind))).toEqual(PASS_ONLY_KINDS);
    });

    // 2,048 items reach the text cap (32,768 code points); 10,000 reach the List cap.
    for (const [size, shapes] of [[32, SHAPES], [512, SHAPES], [2048, SHAPES], [10_000, ["latin"]]] as const) {
      for (const shape of shapes) {
        it(`keeps every cell's work within a fixed multiple of its fuel: ${size} items, ${shape} text`, () => {
          const measured = measure(GENERATORS, size, shape);
          expect(measured.size).toBe(GENERATORS.length);
          const problems = [...measured].flatMap(([id, m]) => workViolations(m).map((problem) => `${id}: ${problem}`));
          expect(problems).toEqual([]);
        });
      }
    }

    it("measures real work, so a bound of zero would fail", () => {
      const measured = [...measure(GENERATORS, 64, "hangul").values()];
      const total = (pick: (m: Measurement) => number) => measured.reduce((sum, m) => sum + pick(m), 0);
      expect(total((m) => m.work.textCodePoints)).toBeGreaterThan(10_000);
      expect(total((m) => m.work.listItems)).toBeGreaterThan(1_000);
      expect(total((m) => m.work.zoneLookups)).toBeGreaterThan(100);
      expect(total((m) => m.work.sortCompares)).toBeGreaterThan(100);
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
      const units = { ...zeroUnits(), textPer16CodePoints: 1, listItem: 10, relationEdge: 1, zoneLookup: 1, arithmetic: 1 };
      const work = { ...zeroWork(), textCodePoints: 16 * 16 + 1, listItems: 4 * 11 + 1, edges: 2, zoneLookups: 2, zoneScan: 77, bigintDigits: 33, sortCompares: 100 };
      const problems = workViolations({ units, work }).map((problem) => problem.split(":")[0]);
      expect(problems).toEqual(["text", "items", "edges", "zone lookups", "zone scan", "exact decimals", "sort"]);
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
      for (const cellFuel of [50, 300, 5_000, 100_000]) {
        const measured = measure(GENERATORS, 512, "combining", cellFuel);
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
