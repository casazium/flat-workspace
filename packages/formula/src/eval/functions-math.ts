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
  for (let i = 0; i < args.length; i++) {
    const n = toNumber(args[i]!);
    if (typeof n !== "number") return n;
    if (kinds[i] !== "whole") {
      numbers.push(n);
      continue;
    }
    const whole = Math.trunc(snap(n));
    if (!Number.isSafeInteger(whole)) return errorValue("#NUM!");
    numbers.push(whole === 0 ? 0 : whole);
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

/** k multiples of s, moved one multiple if rounding put it on the wrong side of the limit. */
function onCorrectSide(k: number, s: number, limit: number, away: boolean): number {
  const wrong = (r: number) => (away ? Math.abs(r) < Math.abs(limit) : Math.abs(r) > Math.abs(limit));
  const result = canon(k * s);
  if (!wrong(result)) return result;
  const stepped = canon((away ? k + 1 : k - 1) * s);
  return wrong(stepped) ? limit : stepped;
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
    const ratio = n / s;
    if (ratio === 0) return useCeil ? canon(s) : 0;
    if (!Number.isFinite(ratio)) return numberResult(canon(n));
    const q = snap(ratio);
    return numberResult(onCorrectSide(useCeil ? Math.ceil(q) : Math.floor(q), s, canon(n), useCeil));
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
