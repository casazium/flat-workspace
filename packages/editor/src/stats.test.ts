import { describe, expect, it } from "vitest";
import { percentile, round, summarize } from "./stats.ts";

describe("percentile", () => {
  describe("positive", () => {
    it("uses the nearest rank", () => {
      const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      expect(percentile(s, 95)).toBe(10);
      expect(percentile(s, 50)).toBe(5);
      expect(percentile(s, 10)).toBe(1);
      expect(percentile(s, 100)).toBe(10);
    });

  });

  describe("negative", () => {
    it("rejects no samples and out-of-range p", () => {
      expect(() => percentile([], 50)).toThrow(/no samples/);
      expect(() => percentile([1], 0)).toThrow(/p must be/);
      expect(() => percentile([1], 101)).toThrow(/p must be/);
      expect(() => percentile([1], Number.NaN)).toThrow(/p must be/);
    });
  });

  describe("edge cases", () => {
    it("works with a single sample", () => {
      expect(percentile([7], 95)).toBe(7);
      expect(percentile([7], 100)).toBe(7);
      expect(percentile([7], 0.0001)).toBe(7);
    });

    it("returns the last sample at p exactly 100 and rejects just over 100", () => {
      expect(percentile([1, 2, 3], 100)).toBe(3);
      expect(() => percentile([1, 2, 3], 100.000001)).toThrow(/p must be/);
      expect(() => percentile([1], Number.POSITIVE_INFINITY)).toThrow(/p must be/);
      expect(() => percentile([1], -50)).toThrow(/p must be/);
    });

    it("moves to the next rank just past a rank boundary", () => {
      expect(percentile([1, 2], 50)).toBe(1);
      expect(percentile([1, 2], 50.0001)).toBe(2);
    });

    it("returns the same value for identical samples at any p", () => {
      expect([1, 50, 95, 100].map((p) => percentile([4, 4, 4, 4], p))).toEqual([4, 4, 4, 4]);
    });

    it("clamps the rank to 1 when p / 100 underflows to 0 (smallest positive p returns the first sample)", () => {
      expect(percentile([1, 2], Number.MIN_VALUE)).toBe(1);
      expect(percentile([9], Number.MIN_VALUE)).toBe(9);
    });
  });
});

describe("summarize", () => {
  describe("positive", () => {
    it("summarizes an odd number of unsorted samples", () => {
      expect(summarize([5, 1, 3])).toEqual({ runs: 3, median: 3, p95: 5, min: 1, max: 5 });
    });

    it("averages the middle pair for an even count", () => {
      expect(summarize([4, 1, 3, 2])).toMatchObject({ median: 2.5, min: 1, max: 4 });
    });

    it("does not mutate its input", () => {
      const input = [3, 1, 2];
      summarize(input);
      expect(input).toEqual([3, 1, 2]);
    });

    it("accepts zero durations", () => {
      expect(summarize([0, 0])).toMatchObject({ median: 0, p95: 0 });
    });
  });

  describe("negative", () => {
    it.each([[[]], [[1, -1]], [[1, Number.NaN]], [[Number.POSITIVE_INFINITY]]])("rejects %j", (samples) => {
      expect(() => summarize(samples)).toThrow(RangeError);
    });
  });

  describe("edge cases", () => {
    it("summarizes a single sample", () => {
      expect(summarize([7])).toEqual({ runs: 1, median: 7, p95: 7, min: 7, max: 7 });
    });

    it("summarizes identical samples", () => {
      expect(summarize([3, 3, 3, 3])).toEqual({ runs: 4, median: 3, p95: 3, min: 3, max: 3 });
    });

    it("uses nearest rank for p95 at 20 and 21 samples (19th value in both)", () => {
      expect(summarize(Array.from({ length: 20 }, (_, i) => i + 1))).toEqual({ runs: 20, median: 10.5, p95: 19, min: 1, max: 20 });
      expect(summarize(Array.from({ length: 21 }, (_, i) => i))).toEqual({ runs: 21, median: 10, p95: 19, min: 0, max: 20 });
    });

    it("keeps very small values exact in min, max and p95; the halved median underflows to 0", () => {
      expect(summarize([Number.MIN_VALUE, 0])).toEqual({ runs: 2, median: 0, p95: Number.MIN_VALUE, min: 0, max: Number.MIN_VALUE });
      expect(summarize([1e-9, 3e-9])).toMatchObject({ runs: 2, p95: 3e-9, min: 1e-9, max: 3e-9 });
      expect(summarize([1e-9, 3e-9]).median).toBeCloseTo(2e-9, 20);
    });

    it("handles very large values when the median is a single sample", () => {
      expect(summarize([1e308, 1e308, 1])).toEqual({ runs: 3, median: 1e308, p95: 1e308, min: 1, max: 1e308 });
    });

    it("does not overflow the even-count median near Number.MAX_VALUE", () => {
      expect(summarize([Number.MAX_VALUE, Number.MAX_VALUE])).toEqual({
        runs: 2,
        median: Number.MAX_VALUE,
        p95: Number.MAX_VALUE,
        min: Number.MAX_VALUE,
        max: Number.MAX_VALUE,
      });
      expect(summarize([0, Number.MAX_VALUE]).median).toBe(Number.MAX_VALUE / 2);
    });

    it("accepts negative zero (it is not < 0) and keeps its sign", () => {
      expect(Object.is(summarize([-0]).median, -0)).toBe(true);
    });

    it("sorts numerically, not lexically", () => {
      expect(summarize([10, 9, 100, 1])).toEqual({ runs: 4, median: 9.5, p95: 100, min: 1, max: 100 });
    });

    it("rejects the whole input when only the last of many samples is bad, without mutating it", () => {
      const input = [...Array.from({ length: 999 }, () => 1), -1];
      expect(() => summarize(input)).toThrow(/finite and non-negative/);
      expect(input).toHaveLength(1000);
      expect(input.at(-1)).toBe(-1);
    });
  });
});

describe("round", () => {
  describe("positive", () => {
    it("rounds to one decimal by default, or the given digits", () => {
      expect(round(12.345)).toBe(12.3);
      expect(round(12.345, 2)).toBe(12.35);
      expect(round(12.5, 0)).toBe(13);
    });
  });

  describe("negative", () => {
    it("keeps NaN as NaN rather than inventing a number", () => {
      expect(round(Number.NaN)).toBeNaN();
    });
  });

  describe("edge cases", () => {
    it("rounds half away from zero for positives but toward +Infinity for negatives (Math.round)", () => {
      expect(round(2.5, 0)).toBe(3);
      expect(round(-2.5, 0)).toBe(-2);
      expect(round(-1.25)).toBe(-1.2);
    });

    it("inherits binary floating-point error: 1.005 rounds down to 1 at two digits", () => {
      expect(round(1.005, 2)).toBe(1);
    });

    it("returns negative zero for small negatives", () => {
      expect(Object.is(round(-0.04), -0)).toBe(true);
    });

    it("supports negative digits (round to tens) and zero digits", () => {
      expect(round(123.456, -1)).toBe(120);
      expect(round(123.456, 0)).toBe(123);
    });

    it("passes very large and infinite values through, and flushes very small ones to zero", () => {
      expect(round(1e21)).toBe(1e21);
      expect(round(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
      expect(round(1e-10)).toBe(0);
    });
  });
});
