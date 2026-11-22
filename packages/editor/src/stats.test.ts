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

    it("works with a single sample", () => {
      expect(percentile([7], 95)).toBe(7);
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
});
