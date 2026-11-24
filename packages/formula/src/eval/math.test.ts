import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { rng } from "../testing.ts";
import { exp, ln, log10, logBase, power, powReal, powWhole } from "./math.ts";
import { ulp } from "./number.ts";

type Vectors = { exp: [number, number][]; ln: [number, number][]; log10: [number, number][]; whole: [number, number, number][]; real: [number, number, number][] };
const vectors = JSON.parse(readFileSync(new URL("../../fixtures/math-vectors.json", import.meta.url), "utf8")) as Vectors;
const source = readFileSync(new URL("./math.ts", import.meta.url), "utf8");
const numberSource = readFileSync(new URL("./number.ts", import.meta.url), "utf8");

/** Rules of the `^` table that the generated vectors don't reach. */
const POWER_RULES: [number, number, number | string][] = [
  [0, 0, "#NUM!"],
  [0, 2.5, 0],
  [0, -2.5, "#DIV/0!"],
  [-2, 0.5, "#NUM!"],
  [-8, 1.5, "#NUM!"],
  [2, 0.5000000000000001, Math.SQRT2],
  [1e300, 0.5000000000000001, Math.sqrt(1e300)],
  [3, 2.0000000000000004, 9],
  [-2, 3, -8],
  [-2, 3.0000000000000004, -8],
  [5, 0, 1],
  [-5, 0, 1],
  [1 + 2 ** -52, 2 ** 60, 1.5114276650040605e111],
  [-1.000000000001, 123456789012345.5, "#NUM!"],
  [1e300, 0.30000000000000004, 9.999999999999924e89],
  [3 * 2 ** -215, 5, 122 * 5e-324],
  [-3 * 2 ** -215, 5, -122 * 5e-324],
  [2, 1024, Infinity],
  [2, -1075, 0],
  [-2, -1075, 0],
];

// ---- An independent reference: fixed-point BigInt with 400 fractional bits and a different algorithm for ln. ----

const F = 400n;
const UNIT = 1n << F;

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

/** x * 2^-k in fixed point. */
function fixed(x: number, k = 0n): bigint {
  const { n, shift } = exact(x);
  const by = F - shift - k;
  return by >= 0n ? n << by : n >> -by;
}

function fixedExp(v: bigint): bigint {
  const r = v >> 16n;
  let term = UNIT;
  let sum = UNIT;
  for (let i = 1n; i < 70n && term !== 0n; i++) {
    term = ((term * r) >> F) / i;
    sum += term;
  }
  for (let i = 0; i < 16; i++) sum = (sum * sum) >> F;
  return sum;
}

/** Halley's iteration on the exponential, for v in [1, 2]. */
function fixedLnNearOne(v: bigint): bigint {
  let y = fixed(Math.log(Number(v >> (F - 60n)) / 2 ** 60));
  for (let i = 0; i < 5; i++) {
    const e = fixedExp(y);
    y += (2n * (v - e) * UNIT) / (v + e);
  }
  return y;
}

const LN2_FIXED = fixedLnNearOne(2n * UNIT);
const LN10_FIXED = fixedLn(10);

function fixedLn(x: number): bigint {
  const { n, shift } = exact(x);
  const length = BigInt(n.toString(2).length);
  const v = n << (F - (length - 1n));
  return fixedLnNearOne(v) + (length - 1n - shift) * LN2_FIXED;
}

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Within one ulp of e^p, for a result in the normal range. */
function expWithinUlp(result: number, p: bigint): boolean {
  const k = (2n * p + LN2_FIXED) / (2n * LN2_FIXED) - (2n * p + LN2_FIXED < 0n ? 1n : 0n);
  const truth = fixedExp(p - k * LN2_FIXED);
  return abs(fixed(result, k) - truth) <= fixed(ulp(result), k);
}

const withinUlp = (result: number, truth: bigint) => abs(fixed(result) - truth) <= fixed(ulp(result));

/** Correctly rounded: |result - x^n| is at most half an ulp, in exact rational arithmetic. */
function correctlyRounded(result: number, x: number, n: number): boolean {
  const base = exact(Math.abs(x));
  const size = BigInt(Math.abs(n));
  const top = base.n ** size;
  const bottom = 1n << (base.shift * size);
  const [A, B] = n >= 0 ? [top, bottom] : [bottom, top];
  const r = exact(Math.abs(result));
  const u = exact(ulp(result));
  const shift = r.shift > u.shift ? r.shift : u.shift;
  const gap = abs((r.n * B) << (shift - r.shift)) - (A << shift);
  return 2n * abs(gap) <= (u.n * B) << (shift - u.shift);
}

function sampleNormal(next: (n: number) => number, low: number, high: number): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, (((next(high - low) + low) << 20) | next(1 << 20)) >>> 0);
  view.setUint32(4, next(4294967296));
  return view.getFloat64(0);
}

// ---- Mutants ----

type Api = { exp: typeof exp; ln: typeof ln; log10: typeof log10; logBase: typeof logBase; powWhole: typeof powWhole; powReal: typeof powReal; power: typeof power };

function load(text: string): Api {
  const strip = (code: string) => stripTypeScriptTypes(code).replace(/^import .*$/gm, "").replace(/^export /gm, "");
  return new Function(`${strip(readFileSync(new URL("./work.ts", import.meta.url), "utf8"))}\n${strip(numberSource)}\n{${strip(text)}\nreturn { exp, ln, log10, logBase, powWhole, powReal, power };}`)() as Api;
}

function failures(api: Api): number {
  let count = 0;
  const miss = (a: unknown, b: unknown) => {
    if (!Object.is(a, b)) count++;
  };
  for (const [x, want] of vectors.exp) miss(api.exp(x), want);
  for (const [x, want] of vectors.ln) miss(api.ln(x), want);
  for (const [x, want] of vectors.log10) miss(api.log10(x), want);
  for (const [x, n, want] of vectors.whole) miss(api.powWhole(x, n), want);
  for (const [x, y, want] of vectors.real) miss(api.powReal(x, y), want);
  for (const [x, y, want] of POWER_RULES) miss(api.power(x, y), want);
  for (const [x, y, want] of vectors.real) miss(api.power(x, y), want);
  miss(api.logBase(8, 2), 3);
  miss(api.logBase(1000.000000000002, 10), 3);
  return count;
}

const MUTANTS: [string, string, string][] = [
  ["ln 2's low word is wrong", "l: 2.3190468138462996e-17", "l: 2.3190468138462996e-16"],
  ["ln 10's low word has the wrong sign", "l: -2.1707562233822494e-16", "l: 2.1707562233822494e-16"],
  ["a subnormal tie rounds up", "away > 0 || (away === 0 && whole - 2 * half === 1)", "away >= 0"],
  ["a subnormal never rounds up", "? whole + 1 : whole", "? whole : whole"],
  ["a subnormal tie ignores parity", "const half = Math.floor(whole / 2);", "const half = 0;"],
  ["a reciprocal keeps the exponent", "-state.e)", "state.e)"],
  ["the sign is dropped", "negative ? -result : result", "result"],
  ["every negative base stays positive", "x < 0 && size - 2 * Math.floor(size / 2) === 1", "false"],
  ["exp's series is short", "TAYLOR_TERMS = 10", "TAYLOR_TERMS = 3"],
  ["ln's series is short", "ATANH_TERMS = 22", "ATANH_TERMS = 4"],
  ["exp scales by the wrong power", "EXP_SCALE = 1 / 512", "EXP_SCALE = 1 / 256"],
  ["a noisy half skips SQRT", "n === 0.5 ? Math.sqrt(x) : powReal(x, n)", "powReal(x, y)"],
  ["whole powers use the raw exponent", "if (n === Math.floor(n)) return powWhole(x, n);", "if (y === Math.floor(y)) return powWhole(x, y);"],
  ["exponents route through canon", "const n = snap(y);", "const n = canon(y);"],
  ["fractional powers use the raw exponent", "powReal(x, n)", "powReal(x, y)"],
  ["fractional powers swap their arguments", "powReal(x, n)", "powReal(n, x)"],
  ["0^0 is 1", "if (y === 0) return \"#NUM!\";", "if (y === 0) return 1;"],
  ["0 to a negative power is 0", "return y > 0 ? 0 : \"#DIV/0!\";", "return 0;"],
  ["a negative base is allowed", "if (x < 0) return \"#NUM!\";", ""],
  ["LOG doesn't remove noise", "return near === Math.floor(near) ? near : ratio;", "return ratio;"],
  ["powers skip the multiply", "if (digits[i] === 1) state", "if (digits[i] === 2) state"],
];

describe("in-house math", () => {
  describe("positive", () => {
    it.each(vectors.exp)("exp(%d) is %d", (x, want) => expect(exp(x)).toBe(want));
    it.each(vectors.ln)("ln(%d) is %d", (x, want) => expect(ln(x)).toBe(want));
    it.each(vectors.log10)("log10(%d) is %d", (x, want) => expect(log10(x)).toBe(want));
    it.each(vectors.whole)("%d^%d is %d", (x, n, want) => expect(powWhole(x, n)).toBe(want));
    it.each(vectors.real)("%d^%d is %d", (x, y, want) => expect(powReal(x, y)).toBe(want));
    it.each(POWER_RULES)("power(%d; %d) is %s", (x, y, want) => expect(power(x, y)).toBe(want));

    it("the reference's constants agree with the code's", () => {
      expect(abs(LN2_FIXED - fixed(0.6931471805599453) - fixed(2.3190468138462996e-17))).toBeLessThan(1n << (F - 106n));
      expect(abs(LN10_FIXED - fixed(2.302585092994046) - fixed(-2.1707562233822494e-16))).toBeLessThan(1n << (F - 104n));
    });

    it("ln and log10 are within one ulp of an independent reference", () => {
      const next = rng(20261124);
      for (let i = 0; i < 1200; i++) {
        const x = sampleNormal(next, i % 2 ? 1016 : 1, i % 2 ? 1030 : 2046);
        if (x === 1) continue;
        const truth = fixedLn(x);
        expect(withinUlp(ln(x), truth), `ln(${x})`).toBe(true);
        expect(withinUlp(log10(x), (truth * UNIT) / LN10_FIXED), `log10(${x})`).toBe(true);
      }
    });

    it("exp is within one ulp of an independent reference", () => {
      const next = rng(5);
      for (let i = 0; i < 1500; i++) {
        const x = (next(1_400_000_000) - 700_000_000) / 1_000_000;
        expect(expWithinUlp(exp(x), fixed(x)), `exp(${x})`).toBe(true);
      }
    });

    it("fractional powers are within one ulp of an independent reference", () => {
      const next = rng(6);
      for (let i = 0; i < 1000; i++) {
        const x = (next(1_000_000) + 1) / 1000;
        const y = (next(2_000_000) - 1_000_000 + 0.5) / 10_000;
        const result = powReal(x, y);
        if (result === Infinity || result < 2.3e-308) continue;
        const p = (fixedLn(x) * fixed(y)) >> F;
        expect(expWithinUlp(result, p), `${x}^${y}`).toBe(true);
      }
    });

    it("whole powers are correctly rounded, in exact arithmetic", () => {
      const next = rng(7);
      for (let i = 0; i < 2500; i++) {
        const x = i % 2 ? (next(1_000_000) + 1) / 977 : sampleNormal(next, 1000, 1046);
        const n = (next(80) + 1) * (next(2) ? 1 : -1);
        const result = powWhole(x, n);
        if (result === Infinity || result === 0) continue;
        expect(correctlyRounded(result, x, n), `${x}^${n}`).toBe(true);
      }
    });

    it("LOG returns the whole answer", () => {
      expect(logBase(8, 2)).toBe(3);
      expect(logBase(1000, 10)).toBe(3);
      expect(logBase(1 / 8, 2)).toBe(-3);
      expect(logBase(2, 8)).toBeCloseTo(1 / 3, 15);
      expect(logBase(1000.000000000002, 10)).toBe(3);
      expect(log10(1000.000000000002)).not.toBe(3);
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

    it("uses only the allowed Math functions, and no decimal or big-integer shortcuts", () => {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
      const used = new Set([...code.matchAll(/Math\.(\w+)/g)].map((m) => m[1]));
      for (const name of used) expect(["sqrt", "floor", "ceil", "trunc", "abs"]).toContain(name);
      expect(code).not.toMatch(/\*\*|BigInt|\d+n\b|toPrecision|toFixed|parseFloat|\bNumber\.(?!NaN)|\bNumber\(/);
    });

    it("returns NaN for input outside each domain, never a plausible number", () => {
      for (const value of [ln(0), ln(-1), ln(Number.NaN), ln(Infinity), log10(0), log10(Infinity), logBase(0, 2), logBase(2, 1), logBase(2, -2), exp(Number.NaN), powWhole(Number.NaN, 2), powWhole(Infinity, 2), powWhole(2, Infinity), powWhole(0, 2), powReal(-1, 0.3), powReal(Infinity, 0.3), powReal(2, Number.NaN), power(Number.NaN, 0), power(0, Number.NaN), power(Infinity, 0.3), power(2, Infinity)]) expect(value).toBeNaN();
    });

    it("reports zero-base and negative-base domain errors", () => {
      expect(power(0, 0)).toBe("#NUM!");
      expect(power(0, -1)).toBe("#DIV/0!");
      expect(power(-1, 0.25)).toBe("#NUM!");
    });

    it("reports overflow as an infinity for the caller", () => {
      expect(exp(710)).toBe(Infinity);
      expect(exp(1e300)).toBe(Infinity);
      expect(powWhole(10, 309)).toBe(Infinity);
      expect(powWhole(-10, 309)).toBe(-Infinity);
      expect(powReal(10, 308.5)).toBe(Infinity);
    });
  });

  describe("edge cases", () => {
    it("ln(1) and log10(1) are exactly 0, and x^0 is 1", () => {
      expect(ln(1)).toBe(0);
      expect(log10(1)).toBe(0);
      expect(powWhole(123.456, 0)).toBe(1);
    });

    it("exp near its limits", () => {
      expect(exp(709.782712893384)).toBeLessThan(Infinity);
      expect(exp(-745.2)).toBe(0);
      expect(exp(-745.1)).toBe(5e-324);
      expect(exp(-1e300)).toBe(0);
    });

    it("exp of a tiny value is 1", () => {
      expect(exp(1e-300)).toBe(1);
      expect(exp(-1e-300)).toBe(1);
      expect(exp(5e-324)).toBe(1);
    });

    it("every exact power of two is exact, across normal and subnormal", () => {
      let want = 1;
      for (let n = 0; n >= -1074; n--) {
        expect(powWhole(2, n)).toBe(want);
        want /= 2;
      }
      want = 1;
      for (let n = 0; n <= 1023; n++) {
        expect(powWhole(2, n)).toBe(want);
        want *= 2;
      }
    });

    it("every exact power of ten that a double holds exactly is exact", () => {
      let want = 1;
      for (let n = 0; n <= 22; n++) {
        expect(powWhole(10, n)).toBe(want);
        want *= 10;
      }
    });

    it("rounds a subnormal result, with ties to even", () => {
      expect(powWhole(0.5, 1074)).toBe(5e-324);
      expect(powWhole(0.5, 1075)).toBe(0);
      expect(powWhole(2, -1076)).toBe(0);
      expect(correctlyRounded(powWhole(3, -678), 3, -678)).toBe(true);
    });

    it("a subnormal base works in both directions", () => {
      expect(powWhole(5e-324, 1)).toBe(5e-324);
      expect(powWhole(5e-324, 2)).toBe(0);
      expect(powWhole(5e-324, -1)).toBe(Infinity);
      expect(ln(5e-324)).toBeCloseTo(-744.4400719213812, 10);
    });

    it("handles enormous whole exponents without losing the sign or overflowing midway", () => {
      expect(powWhole(1, 1e300)).toBe(1);
      expect(powWhole(-1, 1e300)).toBe(1);
      expect(powWhole(-1, 9007199254740991)).toBe(-1);
      expect(powWhole(2, 1e300)).toBe(Infinity);
      expect(powWhole(2, -1e300)).toBe(0);
      expect(powWhole(0.5, 1e300)).toBe(0);
      expect(powWhole(-2, 1e300)).toBe(Infinity);
    });

    it("LOG keeps real differences from a whole number, and large results", () => {
      expect(logBase(1e15 * (1 + 1e-13), 10)).toBe(log10(1e15 * (1 + 1e-13)));
      expect(logBase(1e300, 1 + 2 ** -52)).toBeNaN();
      expect(logBase(2, 1.000000000001)).toBeGreaterThan(1e11);
    });

    it("never returns negative zero", () => {
      for (const value of [powWhole(-2, -1075), powWhole(-0.5, 1075), power(0, 3)]) expect(Object.is(value, -0)).toBe(false);
    });

    it("is repeatable, with no state left between calls", () => {
      const first = [exp(1.5), ln(7), log10(7), powReal(2, 0.3), powWhole(1.1, 37)];
      powWhole(5e-324, -1);
      exp(1e300);
      expect([exp(1.5), ln(7), log10(7), powReal(2, 0.3), powWhole(1.1, 37)]).toEqual(first);
    });
  });
});
