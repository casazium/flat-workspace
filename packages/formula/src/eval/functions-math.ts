import { toNumber } from "./convert.ts";
import { exp, ln, log10, logBase } from "./math.ts";
import { binaryFraction, canon, decimalOf, isSubnormal, powerOfTen, snap } from "./number.ts";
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

/** The floored remainder of two decimals, or null when either needs more than 14 digits or is subnormal. */
function exactModulo(a: number, b: number): number | null {
  if (isSubnormal(a) || isSubnormal(b)) return null;
  const A = decimalOf(a);
  const B = decimalOf(b);
  if (A.digits.length > 14 || B.digits.length > 14) return null;
  if (A.digits.length === 0) return 0;
  const low = Math.min(A.exponent, B.exponent);
  const scaledA = BigInt(A.digits) * powerOfTen(A.exponent - low) * (a < 0 ? -1n : 1n);
  const scaledB = BigInt(B.digits) * powerOfTen(B.exponent - low) * (b < 0 ? -1n : 1n);
  let rest = scaledA % scaledB;
  if (rest !== 0n && rest < 0n !== scaledB < 0n) rest += scaledB;
  return rest === 0n ? 0 : Number(`${rest}e${low}`);
}

function modulo(a: number, b: number): Value {
  if (b === 0) return errorValue("#DIV/0!");
  const finish = (r: number): Value => (canon(r) === canon(b) ? 0 : numberResult(r));
  const exact = exactModulo(snap(a), snap(b));
  if (exact !== null) return finish(exact);
  const quotient = a / b;
  if (quotient !== 0 && Math.abs(quotient) < 1e15) {
    const near = snap(quotient);
    if (near === Math.floor(near)) return 0;
  }
  let rest = a % b;
  if (rest !== 0 && rest < 0 !== b < 0) rest += b;
  return finish(rest);
}

/**
 * The multiple of s reached from n. An n that is already a multiple, apart from binary noise, stays put. Otherwise k
 * rounds the exact decimal quotient, and the result never passes snap(n).
 */
function nearestMultiple(n: number, s: number, away: boolean): number {
  const N = snap(n);
  const S = snap(s);
  const ratio = n / s;
  // Below 1e13 a double quotient still resolves the fractions that snap keeps; above it, use the exact path.
  if (ratio !== 0 && Math.abs(ratio) < 1e13) {
    const near = snap(ratio);
    if (near === Math.floor(near)) return N;
  }
  // Decimals for ordinary values; a subnormal's shortest decimal isn't its value, so it uses its exact binary value.
  let scaledN: bigint;
  let scaledS: bigint;
  let decimalPower = 0;
  if (isSubnormal(N) || isSubnormal(S)) {
    const A = binaryFraction(N);
    const B = binaryFraction(S);
    scaledN = A.numerator << B.shift;
    scaledS = B.numerator << A.shift;
  } else {
    const A = decimalOf(N);
    const B = decimalOf(S);
    decimalPower = Math.min(A.exponent, B.exponent);
    scaledN = BigInt(A.digits) * powerOfTen(A.exponent - decimalPower);
    scaledS = BigInt(B.digits) * powerOfTen(B.exponent - decimalPower);
  }
  const whole = scaledN / scaledS;
  const k = away && scaledN % scaledS !== 0n ? whole + 1n : whole;
  if (k === 0n) return 0;
  let result: number;
  if (k < 9007199254740992n) result = snap(Number(k) * Math.abs(S));
  else if (isSubnormal(N) || isSubnormal(S)) result = Math.abs(N);
  else result = Number(`${k * scaledS}e${decimalPower}`);
  const size = Math.abs(N);
  if (away ? result < size : result > size) result = size;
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
