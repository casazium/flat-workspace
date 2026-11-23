import { canon, snap } from "./number.ts";

/**
 * In-house exp, ln, log10 and powers (semantics design, section 2), computed in double-double arithmetic so every
 * engine gets the same mathBits. The arithmetic uses only + - * /, Math.sqrt, floor, abs and DataView bit access;
 * `snap` routes nearly whole values. Invalid input returns NaN, which the caller reports as `#NUM!`, and the
 * function layer still checks each function's domain.
 */

type DD = { readonly h: number; readonly l: number };

const SPLITTER = 134217729; // 2^27 + 1
const TWO_54 = 18014398509481984;
const MIN_SUBNORMAL = 5e-324;
const SQRT_HALF = 0.7071067811865476;
const EXPONENT_LIMIT = 1099511627776; // 2^40: far past any double, and small enough never to lose integer precision.

const LN2: DD = { h: 0.6931471805599453, l: 2.3190468138462996e-17 };
const LN10: DD = { h: 2.302585092994046, l: -2.1707562233822494e-16 };
const ONE: DD = { h: 1, l: 0 };

const mathBits = new DataView(new ArrayBuffer(8));

function quickTwoSum(a: number, b: number): DD {
  const h = a + b;
  return { h, l: b - (h - a) };
}

function twoSum(a: number, b: number): DD {
  const h = a + b;
  const v = h - a;
  return { h, l: a - (h - v) + (b - v) };
}

function twoProduct(a: number, b: number): DD {
  const h = a * b;
  const ta = SPLITTER * a;
  const aHigh = ta - (ta - a);
  const aLow = a - aHigh;
  const tb = SPLITTER * b;
  const bHigh = tb - (tb - b);
  const bLow = b - bHigh;
  return { h, l: aHigh * bHigh - h + aHigh * bLow + aLow * bHigh + aLow * bLow };
}

function ddAdd(a: DD, b: DD): DD {
  const s = twoSum(a.h, b.h);
  const t = twoSum(a.l, b.l);
  const v = quickTwoSum(s.h, s.l + t.h);
  return quickTwoSum(v.h, t.l + v.l);
}

const ddNegate = (a: DD): DD => ({ h: -a.h, l: -a.l });
const ddScale = (a: DD, power: number): DD => ({ h: a.h * power, l: a.l * power });

function ddMul(a: DD, b: DD): DD {
  const p = twoProduct(a.h, b.h);
  return quickTwoSum(p.h, p.l + (a.h * b.l + a.l * b.h));
}

function ddMulNumber(a: DD, b: number): DD {
  const p = twoProduct(a.h, b);
  return quickTwoSum(p.h, p.l + a.l * b);
}

function ddDiv(a: DD, b: DD): DD {
  const q1 = a.h / b.h;
  let rest = ddAdd(a, ddNegate(ddMulNumber(b, q1)));
  const q2 = rest.h / b.h;
  rest = ddAdd(rest, ddNegate(ddMulNumber(b, q2)));
  const q3 = rest.h / b.h;
  const q = quickTwoSum(q1, q2);
  return ddAdd(q, { h: q3, l: 0 });
}

/** Splits a positive finite double into a mantissa in [0.5, 1) and a binary exponent. */
function decompose(x: number): { m: number; e: number } {
  const scaled = x < 2.2250738585072014e-308;
  mathBits.setFloat64(0, scaled ? x * TWO_54 : x);
  const high = mathBits.getUint32(0);
  const field = (high >>> 20) & 0x7ff;
  mathBits.setUint32(0, ((high & 0x800fffff) | (1022 << 20)) >>> 0);
  return { m: mathBits.getFloat64(0), e: field - 1022 - (scaled ? 54 : 0) };
}

/** 2^k for 0 <= k <= 52. */
function powerOfTwo(k: number): number {
  mathBits.setUint32(0, (1023 + k) << 20);
  mathBits.setUint32(4, 0);
  return mathBits.getFloat64(0);
}

/** Rounds (h + l) * 2^e to one double, once, including subnormals. Expects h in [0.5, 2). */
function toDouble(value: DD, exponent: number): number {
  let { h, l } = value;
  let e = exponent;
  if (h >= 1) {
    h /= 2;
    l /= 2;
    e += 1;
  }
  if (e > 1024) return Infinity;
  if (e >= -1021) {
    mathBits.setFloat64(0, h);
    mathBits.setUint32(0, ((mathBits.getUint32(0) & 0x800fffff) | ((1022 + e) << 20)) >>> 0);
    return mathBits.getFloat64(0);
  }
  const shift = e + 1074;
  if (shift < 0) return 0;
  const unit = powerOfTwo(shift);
  const high = h * unit;
  const low = l * unit;
  const whole = Math.floor(high);
  const away = high - whole - 0.5 + low;
  const half = Math.floor(whole / 2);
  const rounded = away > 0 || (away === 0 && whole - 2 * half === 1) ? whole + 1 : whole;
  return rounded * MIN_SUBNORMAL;
}

const isFinite = (x: number) => x - x === 0;
const isPositiveFinite = (x: number) => x > 0 && isFinite(x);

function normalized(value: DD, exponent: number): { value: DD; e: number } {
  const e = exponent > EXPONENT_LIMIT ? EXPONENT_LIMIT : exponent < -EXPONENT_LIMIT ? -EXPONENT_LIMIT : exponent;
  if (value.h >= 1) return { value: ddScale(value, 0.5), e: e + 1 };
  if (value.h < 0.5) return { value: ddScale(value, 2), e: e - 1 };
  return { value, e };
}

/** x^n for finite non-zero x and whole n, by left-to-right binary exponentiation with the exponent kept apart. */
export function powWhole(x: number, n: number): number {
  if (x === 0 || !isFinite(x) || !isFinite(n)) return Number.NaN;
  if (n === 0) return 1;
  const size = Math.abs(n);
  const negative = x < 0 && size - 2 * Math.floor(size / 2) === 1;
  const { m, e: baseExponent } = decompose(Math.abs(x));
  const base: DD = { h: m, l: 0 };

  const digits: number[] = [];
  for (let rest = size; rest > 0; ) {
    const half = Math.floor(rest / 2);
    digits.push(rest - 2 * half);
    rest = half;
  }

  let state = { value: base, e: baseExponent };
  for (let i = digits.length - 2; i >= 0; i--) {
    state = normalized(ddMul(state.value, state.value), 2 * state.e);
    if (digits[i] === 1) state = normalized(ddMul(state.value, base), state.e + baseExponent);
  }
  if (n < 0) state = normalized(ddDiv(ONE, state.value), -state.e);
  const result = toDouble(state.value, state.e);
  if (result === 0) return 0;
  return negative ? -result : result;
}

const ATANH_TERMS = 22;
const RECIPROCALS: DD[] = [];
for (let i = 0; i <= ATANH_TERMS; i++) RECIPROCALS.push(ddDiv(ONE, { h: 2 * i + 1, l: 0 }));

/** ln(x) for positive finite x: 2 atanh((m-1)/(m+1)) + e ln 2. */
function lnDD(x: number): DD {
  if (x === 1) return { h: 0, l: 0 };
  const parts = decompose(x);
  let { m, e } = parts;
  if (m < SQRT_HALF) {
    m *= 2;
    e -= 1;
  }
  const s = ddDiv({ h: m - 1, l: 0 }, twoSum(m, 1));
  const square = ddMul(s, s);
  let sum = RECIPROCALS[ATANH_TERMS]!;
  for (let i = ATANH_TERMS - 1; i >= 0; i--) sum = ddAdd(RECIPROCALS[i]!, ddMul(square, sum));
  const logM = ddScale(ddMul(s, sum), 2);
  return e === 0 ? logM : ddAdd(ddMulNumber(LN2, e), logM);
}

const TAYLOR_TERMS = 10;
const EXP_SQUARINGS = 9;
const EXP_SCALE = 1 / 512;

/** e^p, rounded once. */
function expDD(p: DD): number {
  if (p.h !== p.h) return Number.NaN;
  if (p.h > 720) return Infinity;
  if (p.h < -760) return 0;
  const k = Math.floor(p.h / LN2.h + 0.5);
  const r = ddScale(ddAdd(p, ddNegate(ddMulNumber(LN2, k))), EXP_SCALE);
  let value = ONE;
  for (let i = TAYLOR_TERMS; i >= 1; i--) value = ddAdd(ONE, ddDiv(ddMul(value, r), { h: i, l: 0 }));
  for (let i = 0; i < EXP_SQUARINGS; i++) value = ddMul(value, value);
  return toDouble(value, k);
}

export function exp(x: number): number {
  return expDD({ h: x, l: 0 });
}

export function ln(x: number): number {
  return isPositiveFinite(x) ? lnDD(x).h : Number.NaN;
}

export function log10(x: number): number {
  return isPositiveFinite(x) ? ddDiv(lnDD(x), LN10).h : Number.NaN;
}

/** LOG(x; b): the ratio of the two logarithms, returning the integer when only binary noise separates them. */
export function logBase(x: number, base: number): number {
  if (!isPositiveFinite(x) || !isPositiveFinite(base) || canon(base) === 1) return Number.NaN;
  const ratio = ddDiv(lnDD(x), lnDD(base)).h;
  const near = snap(ratio);
  return near === Math.floor(near) ? near : ratio;
}

/** x^y for positive x and a y that isn't whole. */
export function powReal(x: number, y: number): number {
  if (!isPositiveFinite(x) || !isFinite(y)) return Number.NaN;
  return expDD(ddMulNumber(lnDD(x), y));
}

/** The `^` operator and POWER. An infinity means overflow, which the caller reports as `#NUM!`. */
export function power(x: number, y: number): number | "#NUM!" | "#DIV/0!" {
  if (!isFinite(x) || !isFinite(y)) return Number.NaN;
  if (x === 0) {
    if (y === 0) return "#NUM!";
    return y > 0 ? 0 : "#DIV/0!";
  }
  const n = snap(y);
  if (n === Math.floor(n)) return powWhole(x, n);
  if (x < 0) return "#NUM!";
  return n === 0.5 ? Math.sqrt(x) : powReal(x, n);
}
