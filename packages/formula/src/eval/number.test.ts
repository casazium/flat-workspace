import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { rng } from "../testing.ts";
import { add, canon, snap, subtract, ulp } from "./number.ts";

type Vectors = { canon: [number, number][]; snap: [number, number][]; add: [number, number, number][]; subtract: [number, number, number][] };
const vectors = JSON.parse(readFileSync(new URL("../../fixtures/number-vectors.json", import.meta.url), "utf8")) as Vectors;
const source = readFileSync(new URL("./number.ts", import.meta.url), "utf8");

/** Exact value of a finite double as numerator over a power of two. Shares no code with number.ts. */
function exact(x: number): { n: bigint; shift: bigint } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const raw = view.getBigUint64(0);
  const field = (raw >> 52n) & 0x7ffn;
  const mantissa = raw & 0xfffffffffffffn;
  const m = field === 0n ? mantissa : mantissa | (1n << 52n);
  const e = (field === 0n ? 1n : field) - 1075n;
  const signed = raw >> 63n === 1n ? -m : m;
  return e >= 0n ? { n: signed << e, shift: 0n } : { n: signed, shift: -e };
}

/** 15 significant digits of a double, rounded on its exact value, ties away from zero. */
function oracleCanon(x: number): number {
  if (Number.isSafeInteger(x)) return x === 0 ? 0 : x;
  const { n, shift } = exact(Math.abs(x));
  const denominator = 1n << shift;
  const size = Math.abs(x);
  if (size >= 1e15 && size < 1e16) {
    const whole = (2n * n + denominator) / (2n * denominator);
    return x < 0 ? -Number(whole) : Number(whole);
  }
  let power = Math.floor(Math.log10(size)) - 14;
  for (;;) {
    const top = power >= 0 ? denominator * 10n ** BigInt(power) : denominator;
    const scaled = power >= 0 ? n : n * 10n ** BigInt(-power);
    const digits = (2n * scaled + top) / (2n * top);
    if (digits >= 10n ** 15n) power++;
    else if (digits < 10n ** 14n) power--;
    else {
      const value = Number(`${x < 0 ? "-" : ""}${digits}e${power}`);
      return Number.isFinite(value) ? value : x;
    }
  }
}

/** The shortest round-trip decimal, as signed integer digits and a power of ten. */
function parts(x: number): { n: bigint; e: number; digits: number } {
  const [mantissa, exponent] = Math.abs(x).toExponential().split("e") as [string, string];
  const text = mantissa.replace(".", "");
  const n = BigInt(text);
  return { n: x < 0 ? -n : n, e: Number(exponent) - (text.length - 1), digits: x === 0 ? 0 : text.replace(/0+$/, "").length };
}

/** snap from its definition, measuring the distance in exact arithmetic. */
function oracleSnap(x: number): number {
  if (Math.abs(x) >= 1e14) return x;
  const c = oracleCanon(x);
  const base = Math.min(Math.abs(x), Math.abs(c));
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, base);
  view.setBigUint64(0, view.getBigUint64(0) + 1n);
  const above = exact(view.getFloat64(0));
  const floor = exact(base);
  const here = exact(x);
  const other = exact(c);
  const shift = [above.shift, floor.shift, here.shift, other.shift].reduce((p, q) => (p > q ? p : q));
  const scale = (v: { n: bigint; shift: bigint }) => v.n << (shift - v.shift);
  const gap = scale(other) - scale(here);
  return (gap < 0n ? -gap : gap) <= 8n * (scale(above) - scale(floor)) ? c : x;
}

const NORMAL = 2.2250738585072014e-308;
const subnormal = (x: number) => x !== 0 && Math.abs(x) < NORMAL;

function oracleAdd(a: number, b: number): number {
  const A = oracleCanon(a);
  const B = oracleCanon(b);
  if (A === -B) return 0;
  const p = parts(A);
  const q = parts(B);
  if (!subnormal(A) && !subnormal(B) && p.digits <= 14 && q.digits <= 14) {
    if (A === 0) return B;
    if (B === 0) return A;
    const low = Math.min(p.e, q.e);
    const sum = p.n * 10n ** BigInt(p.e - low) + q.n * 10n ** BigInt(q.e - low);
    const text = (sum < 0n ? -sum : sum).toString().replace(/0+$/, "");
    if (text.length <= 15) return Number(`${sum}e${low}`);
  }
  const raw = a + b;
  return raw === 0 ? 0 : raw;
}

/** A varied double: decimals people type, noise around them, and full-range bit patterns. */
function sample(next: (n: number) => number): number {
  const sign = next(2) === 0 ? 1 : -1;
  switch (next(5)) {
    case 0:
      return (sign * next(1_000_000)) / 100;
    case 1:
      return (sign * next(1_000_000_000)) / 10 ** next(9);
    case 2:
      return (sign * next(1000)) / (next(99) + 1);
    case 3:
      return sign * (next(1000) / 10) * (1 + (next(17) - 8) * Number.EPSILON);
    default: {
      const view = new DataView(new ArrayBuffer(8));
      view.setUint32(0, ((next(2) << 31) | (next(2047) << 20) | next(1 << 20)) >>> 0);
      view.setUint32(4, next(4294967296));
      return view.getFloat64(0);
    }
  }
}

type Api = { canon: typeof canon; snap: typeof snap; add: typeof add; subtract: typeof subtract };
function load(text: string, work: { bigints: number } = { bigints: 0 }): Api {
  const strip = (code: string) => stripTypeScriptTypes(code).replace(/^import [^;]*;$/gm, "").replace(/^export /gm, "");
  const js = `${strip(readFileSync(new URL("./work.ts", import.meta.url), "utf8"))}\n${strip(text)}`;
  return new Function("work", `${js}\nreturn { canon, snap, add, subtract };`)(work) as Api;
}
const failures = (api: Api): number =>
  vectors.canon.filter(([x, want]) => !Object.is(api.canon(x), want)).length +
  vectors.snap.filter(([x, want]) => !Object.is(api.snap(x), want)).length +
  vectors.add.filter(([a, b, want]) => !Object.is(api.add(a, b), want)).length +
  vectors.subtract.filter(([a, b, want]) => !Object.is(api.subtract(a, b), want)).length;

const MUTANTS: [string, string, string][] = [
  ["a tie rounds down", "size - whole >= 0.5", "size - whole > 0.5"],
  ["canon keeps 14 digits", "x.toPrecision(15)", "x.toPrecision(14)"],
  ["canon's overflow guard is gone", "return Number.isFinite(result) ? result : x;", "return result;"],
  ["snap reaches 16 ulp", "8 * ulp(Math.min", "16 * ulp(Math.min"],
  ["snap excludes exactly 8 ulp", "<= window", "< window"],
  ["snap's window doubles at a power of two", "ulp(Math.min(Math.abs(x), Math.abs(c)))", "ulp(x)"],
  ["subnormals take the decimal path", "!isSubnormal(A) && !isSubnormal(B)", "true"],
  ["snap applies above 1e14", "Math.abs(x) >= 1e14", "Math.abs(x) >= 1e15"],
  ["cancellation is not exact", "if (A === -B) return 0;", ""],
  ["operands may have 15 digits", "decimalB.digits.length <= 14", "decimalB.digits.length <= 15"],
  ["the sum may have 16 digits", "if (end > 15) return null;", "if (end > 16) return null;"],
  ["subtract adds", "return addRule(a, -b);", "return addRule(a, b);"],
  ["the exact path is skipped", "if (exact !== null) return exact;", ""],
];

describe("number rules", () => {
  describe("positive", () => {
    it.each(vectors.canon)("canon(%d) is %d", (x, want) => expect(canon(x)).toBe(want));
    it.each(vectors.snap)("snap(%d) is %d", (x, want) => expect(snap(x)).toBe(want));
    it.each(vectors.add)("%d + %d is %d", (a, b, want) => expect(add(a, b)).toBe(want));
    it.each(vectors.subtract)("%d - %d is %d", (a, b, want) => expect(subtract(a, b)).toBe(want));

    it("a hundred 0.1s minus 10 is 0, in any order", () => {
      const next = rng(7);
      for (let round = 0; round < 20; round++) {
        const items = [...Array<number>(100).fill(0.1), -10];
        for (let i = items.length - 1; i > 0; i--) {
          const j = next(i + 1);
          [items[i], items[j]] = [items[j]!, items[i]!];
        }
        expect(items.reduce(add, 0)).toBe(0);
      }
    });

    it("1-1/3-1/3-1/3 is 0", () => {
      expect(subtract(subtract(subtract(1, 1 / 3), 1 / 3), 1 / 3)).toBe(0);
    });

    it("matches an independent exact oracle", () => {
      const next = rng(20261123);
      for (let i = 0; i < 20_000; i++) {
        const a = sample(next);
        const b = sample(next);
        expect(canon(a), `canon(${a})`).toBe(oracleCanon(a));
        expect(snap(a), `snap(${a})`).toBe(oracleSnap(a));
        expect(add(a, b), `${a} + ${b}`).toBe(oracleAdd(a, b));
        expect(subtract(a, b), `${a} - ${b}`).toBe(oracleAdd(a, -b));
      }
    });

    it("computes ulp at known points", () => {
      expect(ulp(1)).toBe(Number.EPSILON);
      expect(ulp(-1)).toBe(Number.EPSILON);
      expect(ulp(0)).toBe(Number.MIN_VALUE);
      expect(ulp(1e300)).toBeGreaterThan(0);
    });
  });

  describe("negative", () => {
    it.each(MUTANTS)("the vectors catch this mutant: %s", (_name, from, to) => {
      expect(source).toContain(from);
      expect(failures(load(source.replace(from, to)))).toBeGreaterThan(0);
    });

    it("the unmodified source passes the same check", () => {
      expect(failures(load(source))).toBe(0);
    });

    it("leaves non-finite input non-finite, so the caller reports #NUM!", () => {
      expect(canon(Infinity)).toBe(Infinity);
      expect(snap(-Infinity)).toBe(-Infinity);
      expect(ulp(Infinity)).toBeNaN();
      expect(add(Infinity, 1)).toBe(Infinity);
      expect(add(Infinity, -Infinity)).toBeNaN();
      expect(canon(Number.NaN)).toBeNaN();
    });

    it("overflow is an infinity", () => {
      expect(add(1.7e308, 1.7e308)).toBe(Infinity);
      expect(subtract(-1.7e308, 1.7e308)).toBe(-Infinity);
    });

    it("does not use a banned math function", () => {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
      expect(code).not.toMatch(/Math\.(pow|exp|log|expm1|cbrt|hypot)|\*\*/);
    });
  });

  describe("edge cases", () => {
    it("never returns negative zero", () => {
      for (const value of [canon(-0), add(-0, -0), add(0.5, -0.5), subtract(0.1, 0.1), add(-0.5, 0.5)]) expect(Object.is(value, -0)).toBe(false);
    });

    it("canon is odd, idempotent and monotonic across its boundaries", () => {
      for (const boundary of [1e14, 1e15, 2 ** 52, 2 ** 53, 1e16, 1e21, 1e-6, 1e-300, 1]) {
        let x = boundary;
        for (let i = 0; i < 40; i++) x -= ulp(x * (1 - Number.EPSILON));
        let previous = canon(x);
        for (let i = 0; i < 80; i++) {
          x += ulp(x);
          const c = canon(x);
          expect(c).toBeGreaterThanOrEqual(previous);
          expect(canon(c)).toBe(c);
          expect(canon(-x)).toBe(-c);
          previous = c;
        }
      }
    });

    it("ulp covers subnormal, the first normal and the largest double", () => {
      expect(ulp(5e-324)).toBe(5e-324);
      expect(ulp(2.2250738585072014e-308)).toBe(5e-324);
      expect(ulp(4.450147717014403e-308)).toBe(1e-323);
      expect(ulp(2 ** -1000)).toBe(2 ** -1052);
      expect(ulp(2 ** -1040)).toBe(2 ** -1074 * 1);
      expect(ulp(Number.MAX_VALUE)).toBe(2 ** 971);
    });

    it("is unaffected by operand order on the exact path", () => {
      const next = rng(11);
      for (let i = 0; i < 2000; i++) {
        const a = next(1_000_000) / 100;
        const b = -next(1_000_000) / 1000;
        expect(add(a, b)).toBe(add(b, a));
      }
    });

    it("rejects wide exponent gaps before building any big integer", () => {
      const work = { bigints: 0 };
      const counted = load(source.replace("const scaledA = ", "work.bigints++; const scaledA = "), work);
      expect(counted.add(1e308, 1e-308)).toBe(1e308);
      expect(work.bigints).toBe(0);
      expect(counted.add(0.1, 0.2)).toBe(0.3);
      expect(work.bigints).toBe(1);
    });

    it("snap keeps its order across every power of two below 1e14", () => {
      const up = (x: number) => x + ulp(x);
      for (let k = -1000; k < 47; k++) {
        let x = 2 ** k;
        for (let i = 0; i < 12; i++) x -= ulp(x * (1 - Number.EPSILON));
        let previous = snap(x);
        for (let i = 0; i < 24; i++) {
          x = up(x);
          const value = snap(x);
          expect(value, `near 2^${k}`).toBeGreaterThanOrEqual(previous);
          previous = value;
        }
      }
    });

    it("adds subnormals exactly", () => {
      for (let k = 1; k < 2000; k += 7) expect(add(k * 5e-324, k * 5e-324)).toBe(2 * k * 5e-324);
    });

    it("keeps a real small addend next to a large total", () => {
      expect(add(1e14, 0.5)).toBe(100000000000000.5);
      expect(add(100000000000000.5, 0.5)).toBe(100000000000001);
    });
  });
});
