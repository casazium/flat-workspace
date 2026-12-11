import { describe, expect, it } from "vitest";
import { compareBytes } from "./text.ts";

const b = (...bytes: number[]) => new Uint8Array(bytes);
const node = (x: Uint8Array, y: Uint8Array) => Buffer.compare(x, y);

describe("positive", () => {
  it("orders bytes as Node's Buffer.compare does", () => {
    const cases: [Uint8Array, Uint8Array][] = [
      [b(1, 2, 3), b(1, 2, 4)],
      [b(9), b(1, 255)],
      [b(0x61), b(0x61)],
      [b(0xff), b(0x00)],
    ];
    for (const [x, y] of cases) {
      expect(compareBytes(x, y)).toBe(node(x, y));
      expect(compareBytes(y, x)).toBe(node(y, x));
    }
  });
});

describe("negative", () => {
  it("doesn't read past either array, or treat bytes as signed", () => {
    expect(compareBytes(b(0x80), b(0x7f))).toBe(1);
    expect(compareBytes(b(1, 2), b(1, 2, 0))).toBe(-1);
    expect(compareBytes(b(1, 2, 0), b(1, 2))).toBe(1);
  });
});

describe("edge cases", () => {
  it("handles empty arrays, and views onto a larger buffer", () => {
    expect(compareBytes(b(), b())).toBe(0);
    expect(compareBytes(b(), b(0))).toBe(-1);
    const whole = b(5, 1, 2, 3, 5);
    expect(compareBytes(whole.subarray(1, 4), b(1, 2, 3))).toBe(0);
    expect(compareBytes(whole.subarray(1, 4), b(1, 2, 3))).toBe(node(whole.subarray(1, 4), b(1, 2, 3)));
  });
});
