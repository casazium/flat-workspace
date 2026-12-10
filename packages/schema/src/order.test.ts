import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { DIGITS, FIRST_KEY, isKey, keyAfter, keyBetween, MAX_KEY_LENGTH } from "./order.ts";

const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

describe("positive", () => {
  it("starts at the first key and counts up with carry", () => {
    expect(keyAfter(null)).toBe(FIRST_KEY);
    expect(keyAfter("a0000")).toBe("a0001");
    expect(keyAfter("a000z")).toBe("a0010");
    expect(keyAfter("a0zzz")).toBe("a1000");
  });

  it("keeps 5,000 appended keys in order and at the same length", () => {
    const keys = [keyAfter(null)];
    for (let i = 1; i < 5000; i++) keys.push(keyAfter(keys[i - 1]!));
    expect([...keys].sort(byteOrder)).toEqual(keys);
    expect(new Set(keys.map((k) => k.length))).toEqual(new Set([5]));
  });
});

describe("negative", () => {
  it("refuses keys that aren't keys", () => {
    for (const bad of ["", "a b", "a-1", "é", "a".repeat(MAX_KEY_LENGTH + 1)]) {
      expect(isKey(bad)).toBe(false);
      expect(() => keyAfter(bad)).toThrow(RangeError);
    }
  });

  it("refuses to grow a key past the maximum length", () => {
    expect(() => keyAfter("z".repeat(MAX_KEY_LENGTH))).toThrow("no room");
  });
});

describe("edge cases", () => {
  it("grows a key that is all top digits, and the longer key sorts after it", () => {
    expect(keyAfter("zz")).toBe("zz1");
    expect(byteOrder("zz", "zz1")).toBe(-1);
    expect(keyAfter("z".repeat(MAX_KEY_LENGTH - 1))).toHaveLength(MAX_KEY_LENGTH);
  });

  it("uses an alphabet already in byte order, one character long each", () => {
    expect([...DIGITS].sort(byteOrder).join("")).toBe(DIGITS);
    expect(keyAfter("9")).toBe("A");
    expect(keyAfter("Z")).toBe("a");
    expect(keyAfter("0")).toBe("1");
  });
});

/** Keys between two neighbours, for rows moved by hand (M3 PR 4). */
const key = fc.stringMatching(/^[0-9A-Za-z]{1,8}$/);

describe("positive", () => {
  it("puts a key strictly between any two keys in order, never ending in 0", () => {
    fc.assert(
      fc.property(key, key, (x, y) => {
        fc.pre(x !== y && !(y.startsWith(x) && /^0+$/.test(y.slice(x.length))) && !(x.startsWith(y) && /^0+$/.test(x.slice(y.length))));
        const [a, b] = x < y ? [x, y] : [y, x];
        const k = keyBetween(a, b);
        expect(isKey(k)).toBe(true);
        expect(a < k && k < b).toBe(true);
        expect(k.endsWith("0")).toBe(false);
      }),
      { numRuns: 2000 },
    );
  });

  it("puts a key first, last, or alone", () => {
    expect(keyBetween(null, null)).toBe(FIRST_KEY);
    expect(keyBetween("a0005", null)).toBe("a0006");
    const first = keyBetween(null, "a0000");
    expect(first < "a0000" && isKey(first)).toBe(true);
    expect(keyBetween("a0000", "a0001")).toBe("a0000V");
    expect(keyBetween("a0000", "a0002")).toBe("a0001");
  });

  it("keeps room for 500 moves into the same gap, and stays short when moving to the top", () => {
    let low = "a0000";
    const high = "a0001";
    for (let i = 0; i < 500; i++) {
      const k = keyBetween(low, high);
      expect(low < k && k < high).toBe(true);
      low = k;
    }
    let top = "a0000";
    for (let i = 0; i < 500; i++) {
      const k = keyBetween(null, top);
      expect(k < top).toBe(true);
      top = k;
    }
    expect(top.length).toBeLessThan(MAX_KEY_LENGTH);
  });
});

describe("negative", () => {
  it("refuses keys out of order, equal, not keys, or with nothing between them", () => {
    expect(() => keyBetween("a0002", "a0001")).toThrow(RangeError);
    expect(() => keyBetween("a0001", "a0001")).toThrow(RangeError);
    expect(() => keyBetween("a 1", null)).toThrow(RangeError);
    expect(() => keyBetween(null, "é")).toThrow(RangeError);
    expect(() => keyBetween("a0000", "a00000")).toThrow(/no room/);
    expect(() => keyBetween(null, "0")).toThrow(/no room/);
  });
});

describe("edge cases", () => {
  it("goes under a key that starts with 0 or 1, and between a key and its own extension", () => {
    for (const high of ["1", "01", "001", "0001", "10", "z", "a"]) {
      const k = keyBetween(null, high);
      expect(isKey(k) && k < high).toBe(true);
    }
    expect(keyBetween("a", "a1")).toBe("a0V");
    expect(keyBetween("a", "aV") > "a").toBe(true);
    expect(keyBetween("zz", null)).toBe("zz1");
  });

  it("stops at the maximum length rather than making a longer key", () => {
    const long = "a".repeat(MAX_KEY_LENGTH - 1) + "0";
    const next = "a".repeat(MAX_KEY_LENGTH - 1) + "1";
    expect(() => keyBetween(long, next)).toThrow(/no room/);
  });
});
