import { describe, expect, it } from "vitest";
import { DIGITS, FIRST_KEY, isKey, keyAfter, MAX_KEY_LENGTH } from "./order.ts";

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
