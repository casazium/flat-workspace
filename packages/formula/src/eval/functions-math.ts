import { toNumber } from "./convert.ts";
import { exp, ln, log10, logBase } from "./math.ts";
import { canon, decimalOf, isSubnormal, powerOfTen, snap } from "./number.ts";
import { powerOf } from "./operators.ts";
import { DATE_EMPTY, errorValue, isEmpty, isError, numberResult, type Value } from "./value.ts";

/** The math function family (design section 2). Each receives evaluated arguments; arity is checked by the registry. */
export type MathFunction = (args: readonly Value[]) => Value;

type Kind = "number" | "whole";

/** Errors first, then a date-tagged Number argument, then type errors, then whole-number range. */
function numericArgs(args: readonly Value[], kinds: readonly Kind[]): number[] | Value {
  for (const arg of args) if (isError(arg)) return arg;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (kinds[i] === "number" && isEmpty(arg) && arg.date) return DATE_EMPTY;
  }
  const numbers: number[] = [];
  for (const arg of args) {
    const n = toNumber(arg);
    if (typeof n !== "number") return n;
    numbers.push(n);
  }
  for (let i = 0; i < numbers.length; i++) {
    if (kinds[i] !== "whole") continue;
    const whole = Math.trunc(snap(numbers[i]!));
    if (!Number.isSafeInteger(whole)) return errorValue("#NUM!");
    numbers[i] = whole === 0 ? 0 : whole;
  }
  return numbers;
}

function numeric(kinds: readonly Kind[], compute: (numbers: number[], count: number) => Value): MathFunction {
  return (args) => {
    const numbers = numericArgs(args, kinds);
    return Array.isArray(numbers) ? compute(numbers, args.length) : (numbers as Value);
  };
}

const unary = (compute: (x: number) => number) => numeric(["number"], ([x]) => numberResult(compute(x!)));

type Direction = "nearest" | "up" | "down";

/** Rounds the decimal digits of x at 10^-d. x is already canon'd or snapped, so no binary noise is rounded. */
function roundDigits(x: number, d: number, direction: Direction): number {
  if (x === 0) return 0;
  const { digits, exponent } = decimalOf(x);
  const cut = -d - exponent;
  if (cut <= 0) return x;
  const keep = digits.length - cut;
  const kept = keep > 0 ? digits.slice(0, keep) : "0";
  const next = keep >= 0 ? digits.charCodeAt(keep) : 48;
  const up = direction === "up" || (direction === "nearest" && next >= 53);
  const size = Number(`${BigInt(kept) + (up ? 1n : 0n)}e${-d}`);
  return x < 0 ? -size : size;
}

const rounding = (direction: Direction, prepare: (x: number) => number) =>
  numeric(["number", "whole"], ([x, d]) => numberResult(roundDigits(prepare(x!), d ?? 0, direction)));

/** A value written with at most 15 significant digits, like anything a person types. Its shortest decimal is its meaning. */
const isPlainDecimal = (x: number) => !isSubnormal(x) && decimalOf(x).digits.length <= 15;

/**
 * k × s for a whole k, as the double nearest the exact decimal product when s is a plain decimal, otherwise in double.
 * A safe-integer s is plain, so its products are exact before the final rounding.
 * k is a double holding a whole number, so its BigInt is exact.
 */
function times(k: number, s: number): number {
  if (k === 0) return 0;
  if (!isPlainDecimal(s)) return k * s;
  const { digits, exponent } = decimalOf(s);
  const product = BigInt(k) * BigInt(digits) * (s < 0 ? -1n : 1n);
  return Number(`${product}e${exponent}`);
}

/** From here a 15-digit quotient can't hold a whole step count, so the exact paths take over. */
const EXACT_QUOTIENT = 1e15;

/** a − k × b, exactly on the shortest decimals when b is a plain decimal, otherwise in double. */
function remainderAfter(a: number, b: number, k: number): number {
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return Number(BigInt(a) - BigInt(k) * BigInt(b));
  if (!isPlainDecimal(b) || isSubnormal(a)) return a - k * b;
  const x = decimalOf(a);
  const y = decimalOf(b);
  const power = Math.min(x.exponent, y.exponent);
  const exactA = BigInt(x.digits) * powerOfTen(x.exponent - power) * (a < 0 ? -1n : 1n);
  const exactMultiple = BigInt(k) * BigInt(y.digits) * powerOfTen(y.exponent - power) * (b < 0 ? -1n : 1n);
  const difference = exactA - exactMultiple;
  return difference === 0n ? 0 : Number(`${difference}e${power}`);
}

/** The exact floored remainder, for quotients too large for a whole step count. */
function exactRemainder(a: number, b: number): number {
  if (isPlainDecimal(b) && !isSubnormal(a)) {
    const x = decimalOf(a);
    const y = decimalOf(b);
    const power = Math.min(x.exponent, y.exponent);
    const exactA = BigInt(x.digits) * powerOfTen(x.exponent - power) * (a < 0 ? -1n : 1n);
    const exactB = BigInt(y.digits) * powerOfTen(y.exponent - power) * (b < 0 ? -1n : 1n);
    let rest = exactA % exactB;
    if (rest !== 0n && rest < 0n !== exactB < 0n) rest += exactB;
    return rest === 0n ? 0 : Number(`${rest}e${power}`);
  }
  let rest = a % b;
  if (rest !== 0 && rest < 0 !== b < 0) rest += b;
  return rest;
}

function modulo(a: number, b: number): Value {
  if (b === 0) return errorValue("#DIV/0!");
  const finish = (r: number): Value => (canon(r) === canon(b) ? 0 : numberResult(r));
  const q = a / b;
  if (!Number.isFinite(q) || Math.abs(q) >= EXACT_QUOTIENT) return finish(exactRemainder(a, b));
  // The step count comes from the quotient rounded to 15 digits, so a value that displays as a multiple counts as one.
  let k = Math.floor(canon(q));
  if (canon(times(k, b)) === canon(a) || canon(times(k + 1, b)) === canon(a)) return 0;
  let rest = remainderAfter(a, b, k);
  // Rounding the quotient up past a real remainder overshoots by one step; step back instead of wrapping around.
  if (rest !== 0 && rest < 0 !== b < 0) {
    k -= 1;
    rest = remainderAfter(a, b, k);
  }
  return finish(rest);
}

/**
 * For quotients of 1e15 and more: the exact multiple on the shortest decimals when the step is a plain decimal. Any
 * other step is below N's resolution there, so N is as close to a multiple as a double can say.
 */
function exactMultiple(size: number, step: number, away: boolean): number {
  if (!isPlainDecimal(step) || isSubnormal(size)) return size;
  const x = decimalOf(size);
  const y = decimalOf(step);
  const power = Math.min(x.exponent, y.exponent);
  const A = BigInt(x.digits) * powerOfTen(x.exponent - power);
  const B = BigInt(y.digits) * powerOfTen(y.exponent - power);
  // A double holding the nearest value to a multiple is that multiple, so applying FLOOR again leaves it alone.
  const nearest = (2n * A + B) / (2n * B);
  if (Number(`${nearest * B}e${power}`) === size) return size;
  const k = away && A % B !== 0n ? A / B + 1n : A / B;
  return Number(`${k * B}e${power}`);
}

/** The multiple of s reached from n, with the same step count as MOD, never on the wrong side unless it displays as n. */
function nearestMultiple(n: number, s: number, away: boolean): number {
  const size = Math.abs(n);
  const step = Math.abs(s);
  const ratio = size / step;
  if (ratio === 0) return away ? (n < 0 ? -step : step) : 0;
  let result: number;
  if (!Number.isFinite(ratio) || ratio >= EXACT_QUOTIENT) {
    result = exactMultiple(size, step, away);
  } else {
    let k = away ? Math.ceil(canon(ratio)) : Math.floor(canon(ratio));
    result = times(k, step);
    if ((away ? result < size : result > size) && canon(result) !== canon(size)) {
      k += away ? 1 : -1;
      result = times(k, step);
    }
    // When this multiple doesn't display as N but its neighbor does, the neighbor is N, as in MOD.
    const neighbor = k + (away ? -1 : 1);
    if (canon(result) !== canon(size) && neighbor >= 0 && canon(times(neighbor, step)) === canon(size)) result = times(neighbor, step);
  }
  return n < 0 ? -result : result;
}

/** CEILING and FLOOR. `upward` is true for CEILING. */
function multiple(upward: boolean): MathFunction {
  return numeric(["number", "number", "whole"], ([N, givenS, givenMode], count) => {
    const n = N!;
    const s = count < 2 ? (n < 0 ? -1 : 1) : givenS!;
    if (n === 0 || s === 0) return 0;
    if (n < 0 !== s < 0) return errorValue("#NUM!");
    const mode = count < 3 ? 0 : givenMode!;
    // For a negative N in the default mode, "up" is toward zero, so the multiple count rounds down.
    const useCeil = n < 0 && mode === 0 ? !upward : upward;
    return numberResult(nearestMultiple(n, s, useCeil));
  });
}

export const MATH_FUNCTIONS: ReadonlyMap<string, MathFunction> = new Map<string, MathFunction>([
  ["ABS", unary(Math.abs)],
  ["CEILING", multiple(true)],
  ["EXP", unary(exp)],
  ["FLOOR", multiple(false)],
  ["INT", unary((x) => Math.floor(snap(x)))],
  ["LN", unary(ln)],
  ["LOG", numeric(["number", "number"], ([x, b], count) => numberResult(logBase(x!, count < 2 ? 10 : b!)))],
  ["LOG10", unary(log10)],
  ["MOD", numeric(["number", "number"], ([a, b]) => modulo(a!, b!))],
  ["PI", () => Math.PI],
  ["POWER", (args) => powerOf(args[0]!, args[1]!)],
  ["ROUND", rounding("nearest", canon)],
  ["ROUNDDOWN", rounding("down", snap)],
  ["ROUNDUP", rounding("up", snap)],
  ["SIGN", unary((x) => (x > 0 ? 1 : x < 0 ? -1 : 0))],
  ["SQRT", unary((x) => (x < 0 ? Number.NaN : Math.sqrt(x)))],
  ["TRUNC", rounding("down", snap)],
]);
