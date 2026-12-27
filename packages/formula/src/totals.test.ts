import { describe, expect, it } from "vitest";
import { createZoneContext, exactTotal, extremeAt, type Value } from "./index.ts";

/** A whole column's sum, average and extremes, the same in any order (decision 0172). */
const UTC = createZoneContext({ name: "UTC", tzdataVersion: "none", initialOffsetSec: 0, transitions: [] }, Date.UTC(2026, 0, 1));
const day = (days: number): Value => ({ t: "date", days });
const instant = (ms: number): Value => ({ t: "datetime", ms });
const DAY = 86_400_000;
/** The same numbers in another order, the same one each time. */
const shuffled = <T>(list: readonly T[]): T[] => {
  const out = [...list];
  let seed = 7;
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = seed % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

describe("positive", () => {
  it("adds whole numbers and decimals as they are written", () => {
    expect(exactTotal([52_000, 61_000, 45_000])).toEqual({ count: 3, sum: "158000", average: "52666.666666666666666" });
    expect(exactTotal([0.1, 0.2]).sum).toBe("0.3");
    expect(exactTotal([1.5, -2.25, 10]).sum).toBe("9.25");
    expect(exactTotal([-0.5, -0.25])).toEqual({ count: 2, sum: "-0.75", average: "-0.375" });
  });

  it("divides an average exactly, so it rounds as chat's does", () => {
    // As JavaScript divides, 7.35 / 6 is 1.2249999999999999, which rounds to 1.22.
    expect(7.35 / 6).toBeLessThan(1.225);
    expect(exactTotal([7.35, 0, 0, 0, 0, 0]).average).toBe("1.225");
    expect(exactTotal([8.37, 0, 0, 0, 0, 0]).average).toBe("1.395");
  });

  it("finds the lowest and highest number, and the earliest and latest date", () => {
    expect([extremeAt([3, -1, 7], "lowest", UTC), extremeAt([3, -1, 7], "highest", UTC)]).toEqual([1, 2]);
    const dates = [day(10), instant(11 * DAY + 1), day(9)];
    expect([extremeAt(dates, "lowest", UTC), extremeAt(dates, "highest", UTC)]).toEqual([2, 1]);
  });
});

describe("negative", () => {
  it("passes over what is neither a number nor a date", () => {
    const values: Value[] = ["9", true, { t: "empty", date: true }, { t: "error", code: "#VALUE!" }, { t: "list", items: [99] }, 4];
    expect([extremeAt(values, "lowest", UTC), extremeAt(values, "highest", UTC)]).toEqual([5, 5]);
    expect(extremeAt(values.slice(0, 5), "highest", UTC)).toBeNull();
  });

  it("gives none of numbers and dates together, whichever comes first", () => {
    for (const values of [[1, day(2)], [day(2), 1], [1, 2, "x", instant(5)]] as Value[][]) for (const which of ["lowest", "highest"] as const) expect(extremeAt(values, which, UTC)).toBeNull();
  });
});

describe("edge cases", () => {
  it("has a sum but no average of nothing, and both of one", () => {
    expect(exactTotal([])).toEqual({ count: 0, sum: "0", average: null });
    expect(extremeAt([], "lowest", UTC)).toBeNull();
    expect(exactTotal([-0])).toEqual({ count: 1, sum: "0", average: "0" });
    expect(exactTotal([0.07])).toEqual({ count: 1, sum: "0.07", average: "0.07" });
    // Taken from anything that can be gone through once.
    expect(exactTotal(new Set([1, 2]).values()).sum).toBe("3");
  });

  it("keeps every digit past what a number holds, and of very large and small numbers together", () => {
    const most = Number.MAX_SAFE_INTEGER;
    expect(exactTotal([most, most, 1]).sum).toBe("18014398509481983");
    expect(exactTotal([-most, -most, 0.5]).sum).toBe("-18014398509481981.5");
    expect(exactTotal([1e21, 1, 1e-7]).sum).toBe("1000000000000000000001.0000001");
    expect(exactTotal([1e308, 1e308]).sum).toBe(`2${"0".repeat(308)}`);
    expect(exactTotal([1e308, 5e-324, -1e308]).sum).toBe(`0.${"0".repeat(323)}5`);
    expect(exactTotal([5e-324, 5e-324, 5e-324]).average).toBe(`0.${"0".repeat(323)}5`);
  });

  it("is the same in any order, where adding them one by one isn't", () => {
    const thirds = Array.from({ length: 50_000 }, (_, i) => i / 3 + 0.1);
    const one = exactTotal(thirds);
    expect(one.sum).toMatch(/^416663333\.33333333/);
    for (const other of [[...thirds].reverse(), shuffled(thirds)]) expect(exactTotal(other)).toEqual(one);
    const mixed = [0.1, 1e15, -7, 0.25, 12.5, -1e15, 3, 1e-9];
    expect(exactTotal(mixed).sum).toBe("8.850000001");
    expect(exactTotal(shuffled(mixed))).toEqual(exactTotal(mixed));
  });

  it("takes the first of equals, but a day before its own first instant, in any order", () => {
    expect([extremeAt([5, 5], "lowest", UTC), extremeAt([5, 5], "highest", UTC)]).toEqual([0, 0]);
    const both = [instant(3 * DAY), day(3)];
    expect([extremeAt(both, "lowest", UTC), extremeAt(both, "highest", UTC)]).toEqual([1, 0]);
    both.reverse();
    expect([extremeAt(both, "lowest", UTC), extremeAt(both, "highest", UTC)]).toEqual([0, 1]);
  });
});
