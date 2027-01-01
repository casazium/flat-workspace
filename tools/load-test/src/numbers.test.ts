import { describe, expect, it } from "vitest";
import { LIMITS, MAX_LAG_MS, nothing, percentile, randomFrom, TIMED, together, verdict, type Measured } from "./numbers.ts";

const times = (n: number, ms: number) => Array.from({ length: n }, () => ms);
const measured = (change: Partial<Measured>): Measured => ({ ...nothing(), ...change });

describe("positive", () => {
  it("finds the value a share of the values are at or under", () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect([percentile(values, 0.5), percentile(values, 0.95), percentile(values, 1)]).toEqual([50, 95, 100]);
  });
  it("gives the same numbers for the same seed, and others for another", () => {
    const of = (seed: number) => Array.from({ length: 5 }, randomFrom(seed));
    expect(of(7)).toEqual(of(7));
    expect(of(7)).not.toEqual(of(8));
    expect(of(7).every((n) => n >= 0 && n < 1)).toBe(true);
  });
  it("calls a server that answers in time fine", () => {
    expect(verdict(measured({ times: { saved: times(50, LIMITS.saved) }, lagMs: 2 }))).toEqual({ result: "fine", why: [] });
  });
  it("adds up what several threads saw", () => {
    const sum = together([measured({ times: { saved: [1], open: [2] }, failed: { cell: 1 }, notes: { a: 1 }, lagMs: 9 }), measured({ times: { saved: [3] }, failed: { cell: 2, open: 1 }, notes: { a: 1, b: 1 }, lagMs: 2 })]);
    expect(sum).toEqual({ times: { saved: [1, 3], open: [2] }, failed: { cell: 3, open: 1 }, notes: { a: 2, b: 1 }, lagMs: 9 });
  });
});

describe("negative", () => {
  it.each(TIMED)("calls %s over its limit too much, and says so", (name) => {
    const found = verdict(measured({ times: { [name]: times(50, LIMITS[name] + 1) } }));
    expect(found.result).toBe("too much");
    expect(found.why).toEqual([`${name}: ${LIMITS[name] + 1} ms, over ${LIMITS[name]}`]);
  });
  it("calls too many failures of one kind too much, however much else went well", () => {
    expect(verdict(measured({ times: { cellSeen: times(10_000, 1), start: times(18, 1) }, failed: { start: 2, cell: 1, open: 0 } }))).toEqual({ result: "too much", why: ["start: 2 of 20 failed"] });
  });
  it("refuses a share that isn't one", () => {
    expect(() => percentile([1], 1.1)).toThrow(RangeError);
    expect(() => percentile([1], Number.NaN)).toThrow(RangeError);
  });
  it("doesn't trust slow times when this program fell behind", () => {
    const found = verdict(measured({ times: { saved: times(50, 5_000) }, lagMs: MAX_LAG_MS + 1 }));
    expect(found.result).toBe("unsure");
    expect(found.why).toHaveLength(2);
  });
});

describe("edge cases", () => {
  it("has no percentile of nothing, and the only value of one", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect([percentile([9], 0), percentile([9], 0.95)]).toEqual([9, 9]);
  });
  it("leaves the values in the order they came", () => {
    const values = [3, 1, 2];
    percentile(values, 0.5);
    expect(values).toEqual([3, 1, 2]);
  });
  it("is unsure when too little happened, and doesn't judge a rare kind of work", () => {
    expect(verdict(nothing())).toEqual({ result: "unsure", why: ["only 0 things were timed"] });
    expect(verdict(measured({ times: { search: times(19, 99_999), saved: times(20, 1) } })).result).toBe("fine");
    expect(verdict(measured({ times: { search: times(20, 99_999), saved: times(20, 1) } })).result).toBe("too much");
  });
  it("lets a twentieth be slow, and one in a hundred fail, but no more", () => {
    expect(verdict(measured({ times: { saved: [...times(95, 1), ...times(5, 9_999)] } })).result).toBe("fine");
    expect(verdict(measured({ times: { saved: [...times(94, 1), ...times(6, 9_999)] } })).result).toBe("too much");
    expect(verdict(measured({ times: { saved: times(198, 1) }, failed: { saved: 2 } })).result).toBe("fine");
    expect(verdict(measured({ times: { saved: times(197, 1) }, failed: { saved: 2 } })).result).toBe("too much");
  });
  it("counts refusals even when this program fell behind, and trusts it up to the limit", () => {
    expect(verdict(measured({ failed: { start: 9 }, lagMs: MAX_LAG_MS * 5 })).result).toBe("too much");
    expect(verdict(measured({ times: { saved: times(20, 1) }, lagMs: MAX_LAG_MS })).result).toBe("fine");
  });
});
