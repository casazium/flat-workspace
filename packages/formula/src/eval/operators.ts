import { MAX_DAY, MAX_INSTANT, MIN_DAY, MIN_INSTANT, MS_PER_DAY } from "./calendar.ts";
import { UNCHARGED, type DateContext } from "./convert.ts";
import { power } from "./math.ts";
import { add, snap, subtract } from "./number.ts";
import { DATE_EMPTY, errorValue, isEmpty, isError, numberResult, type DateTimeValue, type DateValue, type Value } from "./value.ts";

/** Arithmetic operators (design section 4). `&` needs Unicode normalization and is built with the text functions. */
export type ArithmeticOp = "+" | "-" | "*" | "/" | "^";

const invalid = () => errorValue("#VALUE!");
const isTagged = (value: Value) => isEmpty(value) && value.date;
const isDateLike = (value: Value): value is DateValue | DateTimeValue => typeof value === "object" && (value.t === "date" || value.t === "datetime");
const acceptsTag = (value: Value) => typeof value === "number" || typeof value === "boolean" || isEmpty(value) || isDateLike(value);

/** Number, Logical or untagged Empty as a number; anything else is null. */
function numberLike(value: Value): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return isEmpty(value) && !value.date ? 0 : null;
}

const instantOf = (value: DateValue | DateTimeValue, context: DateContext) => (value.t === "date" ? context.promote(value.days) : value.ms);

function shift(value: DateValue | DateTimeValue, n: number): Value {
  if (value.t === "date") {
    const whole = snap(n);
    if (whole !== Math.floor(whole)) return invalid();
    const days = value.days + whole;
    return days < MIN_DAY || days > MAX_DAY ? errorValue("#NUM!") : { t: "date", days };
  }
  const scaled = Math.abs(n) * MS_PER_DAY;
  const truncated = Math.trunc(scaled);
  const rounded = scaled - truncated >= 0.5 ? truncated + 1 : truncated;
  const ms = value.ms + (n < 0 ? -rounded : rounded);
  // The comparison is written so that a NaN from an overflowing shift is also out of range.
  return ms >= MIN_INSTANT && ms <= MAX_INSTANT ? { t: "datetime", ms: ms === 0 ? 0 : ms } : errorValue("#NUM!");
}

function dateArithmetic(op: "+" | "-", a: Value, b: Value, context: DateContext): Value {
  if (isDateLike(a) && isDateLike(b)) {
    if (op === "+") return invalid();
    if (a.t === "date" && b.t === "date") return numberResult(a.days - b.days);
    return numberResult((instantOf(a, context) - instantOf(b, context)) / MS_PER_DAY);
  }
  if (isDateLike(b)) {
    if (op === "-") return invalid();
    return dateArithmetic("+", b, a, context);
  }
  const date = a as DateValue | DateTimeValue;
  if (isEmpty(b)) return date;
  if (typeof b !== "number") return invalid();
  return shift(date, op === "+" ? b : -b);
}

export function arithmetic(op: ArithmeticOp, a: Value, b: Value, context: DateContext): Value {
  if (isError(a)) return a;
  if (isError(b)) return b;
  if ((isTagged(a) && acceptsTag(b)) || (isTagged(b) && acceptsTag(a))) return DATE_EMPTY;
  if ((op === "+" || op === "-") && (isDateLike(a) || isDateLike(b))) return dateArithmetic(op, a, b, context);
  const x = numberLike(a);
  const y = numberLike(b);
  if (x === null || y === null) return invalid();
  switch (op) {
    case "+":
      return numberResult(add(x, y));
    case "-":
      return numberResult(subtract(x, y));
    case "*":
      return numberResult(x * y);
    case "/":
      return y === 0 ? errorValue("#DIV/0!") : numberResult(x / y);
    case "^": {
      const result = power(x, y);
      return typeof result === "string" ? errorValue(result) : numberResult(result);
    }
  }
}

const NO_DATES: DateContext = { promote: (days) => days, offsetSeconds: () => 0, chargeComplex: UNCHARGED };

/** POWER has exactly the rules of `^`, which never reads the zone. */
export const powerOf = (a: Value, b: Value): Value => arithmetic("^", a, b, NO_DATES);

function unaryNumber(value: Value, apply: (x: number) => number): Value {
  if (isError(value) || isTagged(value)) return value;
  const x = numberLike(value);
  return x === null ? invalid() : numberResult(apply(x));
}

export const negate = (value: Value): Value => unaryNumber(value, (x) => -x);
export const percent = (value: Value): Value => unaryNumber(value, (x) => x / 100);
