import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { FUNCTIONS } from "../registry.ts";
import { rng } from "../testing.ts";
import { civilFromDays, formatDay, formatInstant, MAX_DAY, MAX_INSTANT, MIN_DAY, MIN_INSTANT } from "./calendar.ts";
import { numberToText, toLogical, toNumber, toText, UNCHARGED, type DateContext } from "./convert.ts";
import { MATH_FUNCTIONS } from "./functions-math.ts";
import { canon, snap } from "./number.ts";
import { arithmetic, negate, percent, type ArithmeticOp } from "./operators.ts";
import { DATE_EMPTY, EMPTY, errorValue, type Value } from "./value.ts";

type Vectors = {
  operators: [ArithmeticOp, Value, Value, Value][];
  unary: ["neg" | "pct", Value, Value][];
  functions: [string, Value[], Value][];
  conversions: ["number" | "logical" | "text", Value, Value][];
};
const vectors = JSON.parse(readFileSync(new URL("../../fixtures/operator-vectors.json", import.meta.url), "utf8")) as Vectors;
const FIVE_HOURS = 5 * 3_600_000;
/** A fixed UTC-5 zone. Real zone data arrives with the date functions. */
const context: DateContext = { promote: (days) => days * 86_400_000 + FIVE_HOURS, offsetSeconds: () => -18_000, chargeComplex: UNCHARGED };
/** Zones where a day isn't 24 hours, or that sit ahead of UTC at the range limit. */
const SPRING: DateContext = { promote: (days) => days * 86_400_000 + (days >= 19795 ? 4 : 5) * 3_600_000, offsetSeconds: () => -18_000, chargeComplex: UNCHARGED };
const PLUS_14: DateContext = { promote: (days) => days * 86_400_000 - 14 * 3_600_000, offsetSeconds: () => 50_400, chargeComplex: UNCHARGED };
const ZONE_CASES: [DateContext, Value, Value, Value][] = [
  [SPRING, { t: "date", days: 19800 }, { t: "date", days: 19790 }, 10],
  [SPRING, { t: "datetime", ms: 19800 * 86_400_000 + 4 * 3_600_000 }, { t: "date", days: 19790 }, (10 * 24 - 1) / 24],
  [PLUS_14, { t: "date", days: MIN_DAY }, { t: "datetime", ms: MIN_INSTANT }, -14 / 24],
];
const show = (value: unknown) => JSON.stringify(value);
const convert = (kind: "number" | "logical" | "text", value: Value) => (kind === "number" ? toNumber(value) : kind === "logical" ? toLogical(value) : toText(value, context));
const call = (name: string, ...args: Value[]) => MATH_FUNCTIONS.get(name)!(args);
const noNegativeZero = (value: Value) => expect(Object.is(value, -0)).toBe(false);

type Api = { arithmetic: typeof arithmetic; negate: typeof negate; percent: typeof percent; functions: typeof MATH_FUNCTIONS; toNumber: typeof toNumber; toLogical: typeof toLogical; toText: typeof toText };
const FILES = ["work", "calendar", "number", "math", "value", "convert", "operators", "functions-math"];
const read = (file: string) => readFileSync(new URL(`./${file}.ts`, import.meta.url), "utf8");

/** Rebuilds the modules in one scope, with one file's text replaced. */
function load(file: string, from: string, to: string): Api {
  const parts = FILES.map((name) => {
    const text = read(name);
    if (name === file) expect(text).toContain(from);
    return stripTypeScriptTypes(name === file ? text.replace(from, to) : text).replace(/^import [^;]*;$/gm, "").replace(/^export /gm, "");
  });
  return new Function(`${parts.join("\n")}\nreturn { arithmetic, negate, percent, functions: MATH_FUNCTIONS, toNumber, toLogical, toText };`)() as Api;
}

function failures(api: Api): number {
  let count = 0;
  const check = (compute: () => unknown, want: unknown) => {
    try {
      const got = compute();
      if (show(got) !== show(want) || Object.is(got, -0)) count++;
    } catch {
      count++;
    }
  };
  for (const [op, a, b, want] of vectors.operators) check(() => api.arithmetic(op, a, b, context), want);
  for (const [kind, x, want] of vectors.unary) check(() => (kind === "neg" ? api.negate(x) : api.percent(x)), want);
  for (const [name, args, want] of vectors.functions) check(() => api.functions.get(name)!(args), want);
  for (const [kind, x, want] of vectors.conversions) check(() => (kind === "number" ? api.toNumber(x) : kind === "logical" ? api.toLogical(x) : api.toText(x, context)), want);
  for (const [zone, a, b, want] of ZONE_CASES) check(() => api.arithmetic("-", a, b, zone), want);
  for (const [n, step] of [[975773968473.4044, 0.0014989276193277724], [83596583.37993613, 0.000003874367024819915]] as const) check(() => (api.functions.get("FLOOR")!([n, step]) as number) <= snap(n), true);
  check(() => (api.functions.get("CEILING")!([82892905520.995, 0.002704029709915775]) as number) >= snap(82892905520.995), true);
  return count;
}

const MUTANTS: [string, string, string, string][] = [
  ["operands: the right Error wins", "operators", "if (isError(a)) return a;\n  if (isError(b)) return b;", "if (isError(b)) return b;\n  if (isError(a)) return a;"],
  ["the date tag doesn't spread", "operators", "(isTagged(a) && acceptsTag(b)) || (isTagged(b) && acceptsTag(a))", "false"],
  ["a tag absorbs Text", "operators", "const acceptsTag = (value: Value) => typeof value === \"number\" || typeof value === \"boolean\" || isEmpty(value) || isDateLike(value);", "const acceptsTag = (value: Value) => true;"],
  ["a date accepts fractions", "operators", "if (whole !== Math.floor(whole)) return invalid();", ""],
  ["a date shift skips snap", "operators", "const whole = snap(n);", "const whole = n;"],
  ["a date's range isn't checked", "operators", "days < MIN_DAY || days > MAX_DAY ? errorValue(\"#NUM!\") : { t: \"date\", days }", "{ t: \"date\", days }"],
  ["milliseconds truncate", "operators", "scaled - truncated >= 0.5 ? truncated + 1 : truncated", "truncated"],
  ["Number minus date is allowed", "operators", "if (op === \"-\") return invalid();\n    return dateArithmetic", "return dateArithmetic"],
  ["date plus date is allowed", "operators", "if (op === \"+\") return invalid();", ""],
  ["date plus Logical is allowed", "operators", "if (typeof b !== \"number\") return invalid();", ""],
  ["a mixed difference skips promotion", "operators", "value.t === \"date\" ? context.promote(value.days) : value.ms", "value.t === \"date\" ? value.days * 86400000 : value.ms"],
  ["a date difference uses instants", "operators", "if (a.t === \"date\" && b.t === \"date\") return numberResult(a.days - b.days);", ""],
  ["a promoted instant is range-checked", "operators", "return numberResult((instantOf(a, context) - instantOf(b, context)) / MS_PER_DAY);", "if (instantOf(a, context) < MIN_INSTANT || instantOf(b, context) < MIN_INSTANT) return errorValue(\"#NUM!\");\n    return numberResult((instantOf(a, context) - instantOf(b, context)) / MS_PER_DAY);"],
  ["an Error loses its reason", "operators", "if (isError(a)) return a;\n  if (isError(b)) return b;", "if (isError(a)) return errorValue(a.code);\n  if (isError(b)) return b;"],
  ["a millisecond tie rounds down", "operators", "scaled - truncated >= 0.5", "scaled - truncated > 0.5"],
  ["division by zero overflows", "operators", "y === 0 ? errorValue(\"#DIV/0!\") : numberResult(x / y)", "numberResult(x / y)"],
  ["negation leaves -0", "operators", "x === null ? invalid() : numberResult(apply(x))", "x === null ? invalid() : apply(x)"],
  ["whole arguments round", "functions-math", "Math.trunc(snap(numbers[i]!))", "Math.round(snap(numbers[i]!))"],
  ["a tag beats an Error", "functions-math", "for (const arg of args) if (isError(arg)) return arg;", ""],
  ["a tagged digit count blanks the result", "functions-math", "kinds[i] === \"number\" && isEmpty(arg) && arg.date", "isEmpty(arg) && arg.date"],
  ["whole arguments floor", "functions-math", "Math.trunc(snap(numbers[i]!))", "Math.floor(snap(numbers[i]!))"],
  ["a list's format error hides an Error item", "convert", "if (firstError !== undefined) return firstError as ErrorValue;", ""],
  ["POWER differs from ^", "functions-math", "[\"POWER\", (args) => powerOf(args[0]!, args[1]!)]", "[\"POWER\", numeric([\"number\", \"number\"], ([x, y]) => powerOf(x!, y!))]"],
  ["half rounds at 6", "functions-math", "next >= 53", "next >= 54"],
  ["ROUND skips canon", "functions-math", "rounding(\"nearest\", canon)", "rounding(\"nearest\", (x) => x)"],
  ["ROUNDDOWN skips snap", "functions-math", "[\"ROUNDDOWN\", rounding(\"down\", snap)]", "[\"ROUNDDOWN\", rounding(\"down\", (x) => x)]"],
  ["ROUNDUP rounds down", "functions-math", "[\"ROUNDUP\", rounding(\"up\", snap)]", "[\"ROUNDUP\", rounding(\"down\", snap)]"],
  ["MOD can return its divisor", "functions-math", "(canon(r) === canon(b) ? 0 : numberResult(r))", "numberResult(r)"],
  ["the step count skips canon", "functions-math", "let k = away ? Math.ceil(canon(ratio)) : Math.floor(canon(ratio));", "let k = away ? Math.ceil(ratio) : Math.floor(ratio);"],
  ["MOD's step count skips canon", "functions-math", "let k = Math.floor(canon(q));", "let k = Math.floor(q);"],
  ["a plain step multiplies in binary", "functions-math", "  if (!isPlainDecimal(s)) return k * s;", "  return k * s;"],
  ["an overshoot isn't corrected", "functions-math", "      k += away ? 1 : -1;\n      result = times(k, step);", ""],
  ["a display-equal neighbor is ignored", "functions-math", "if (canon(result) !== canon(size) && neighbor >= 0 && canon(times(neighbor, step)) === canon(size)) result = times(neighbor, step);", ""],
  ["the neighbor replaces a display-equal multiple", "functions-math", "if (canon(result) !== canon(size) && neighbor >= 0", "if (neighbor >= 0"],
  ["MOD wraps an overshoot", "functions-math", "    k -= 1;\n    rest = remainderAfter(a, b, k);", "    rest += b;"],
  ["MOD ignores the next multiple", "functions-math", " || canon(times(k + 1, b)) === canon(a)) return 0;", ") return 0;"],
  ["a huge quotient takes a step count", "functions-math", "if (!Number.isFinite(q) || Math.abs(q) >= EXACT_QUOTIENT) return finish(exactRemainder(a, b));", "if (!Number.isFinite(q)) return finish(exactRemainder(a, b));"],
  ["a remainder is computed in binary", "functions-math", "  if (!isPlainDecimal(b) || isSubnormal(a)) return a - k * b;", "  return a - k * b;"],
  ["an exact remainder keeps the dividend's sign", "functions-math", "if (rest !== 0n && rest < 0n !== exactB < 0n) rest += exactB;", ""],
  ["CEILING ignores the mode", "functions-math", "n < 0 && mode === 0 ? !upward : upward", "n < 0 ? !upward : upward"],
  ["CEILING ignores a negative N", "functions-math", "n < 0 && mode === 0 ? !upward : upward", "upward"],
  ["an explicit empty S takes the default", "functions-math", "count < 2 ? (n < 0 ? -1 : 1) : givenS!", "givenS || (n < 0 ? -1 : 1)"],
  ["integer remainders use double", "functions-math", "  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return Number(BigInt(a) - BigInt(k) * BigInt(b));\n", ""],
  ["large quotients keep a 15-digit count", "functions-math", "if (!Number.isFinite(q) || Math.abs(q) >= EXACT_QUOTIENT) return finish(exactRemainder(a, b));", "if (!Number.isFinite(q)) return finish(exactRemainder(a, b));"],
  ["a large FLOOR returns N", "functions-math", "    result = exactMultiple(size, step, away);", "    result = size;"],
  ["a large repeated FLOOR moves", "functions-math", "  if (Number(`${nearest * B}e${power}`) === size) return size;\n", ""],
  ["opposite signs are allowed", "functions-math", "if (n < 0 !== s < 0) return errorValue(\"#NUM!\");", ""],
  ["LOG's explicit empty base is 10", "functions-math", "count < 2 ? 10 : b!", "b || 10"],
  ["Empty converts to 1", "convert", "return value.t === \"empty\" ? 0 : notConvertible();", "return value.t === \"empty\" ? 1 : notConvertible();"],
  ["text converts to a number", "convert", "if (typeof value === \"string\") return notConvertible();\n  if (value.t === \"error\") return value;\n  return value.t === \"empty\" ? 0", "if (typeof value === \"string\") return Number(value);\n  if (value.t === \"error\") return value;\n  return value.t === \"empty\" ? 0"],
  ["number text skips canon", "convert", "String(canon(x))", "String(x)"],
  ["exponents stay lowercase", "convert", ".replace(\"e\", \"E\")", ""],
  ["a list hides an Error item", "convert", "if (typeof text !== \"string\") return text;", "if (typeof text !== \"string\") continue;"],
  ["list items join without a space", "convert", "parts.join(\", \")", "parts.join(\",\")"],
];

describe("operators, conversions and math functions", () => {
  describe("positive", () => {
    it.each(vectors.operators.map((c) => [show(c[1]), c[0], show(c[2]), show(c[3]), c] as const))("%s %s %s is %s", (_a, _op, _b, _want, c) => {
      expect(arithmetic(c[0], c[1], c[2], context)).toStrictEqual(c[3]);
    });
    it.each(vectors.unary.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("%s %s is %s", (_kind, _x, _want, c) => {
      expect(c[0] === "neg" ? negate(c[1]) : percent(c[1])).toStrictEqual(c[2]);
    });
    it.each(vectors.functions.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("%s%s is %s", (_name, _args, _want, c) => {
      expect(MATH_FUNCTIONS.get(c[0])!(c[1])).toStrictEqual(c[2]);
    });
    it.each(vectors.conversions.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("to %s of %s is %s", (_kind, _x, _want, c) => {
      expect(convert(c[0], c[1])).toStrictEqual(c[2]);
    });

    it("implements exactly the registry's math category", () => {
      const names = [...FUNCTIONS.values()].filter((f) => f.category === "math").map((f) => f.name).sort();
      expect([...MATH_FUNCTIONS.keys()].sort()).toEqual(names);
    });

    it("the calendar agrees with an independent calendar across its whole range", () => {
      const date = new Date(0);
      for (let days = MIN_DAY; days <= MAX_DAY; days++) {
        date.setTime(days * 86_400_000);
        const civil = civilFromDays(days);
        if (civil.year !== date.getUTCFullYear() || civil.month !== date.getUTCMonth() + 1 || civil.day !== date.getUTCDate()) throw new Error(`wrong calendar day: ${days}`);
      }
    });

    it("rounds like an exact decimal reference", () => {
      const next = rng(31);
      for (let i = 0; i < 4000; i++) {
        const scaled = next(2_000_000_000) - 1_000_000_000;
        const places = next(6);
        const x = Number(`${scaled}e-${places}`);
        const d = next(places + 6) - 3;
        const unit = 10n ** BigInt(places - d < 0 ? 0 : places - d);
        const size = BigInt(Math.abs(scaled));
        const q = size / unit;
        const r = size % unit;
        const nearest = 2n * r >= unit ? q + 1n : q;
        const up = r > 0n ? q + 1n : q;
        const sign = scaled < 0 ? -1 : 1;
        const value = (n: bigint) => (n === 0n ? 0 : sign * Number(`${n}e${places - d < 0 ? -places : -d}`));
        expect(call("ROUND", x, d), `ROUND(${x};${d})`).toBe(value(nearest));
        expect(call("ROUNDUP", x, d), `ROUNDUP(${x};${d})`).toBe(value(up));
        expect(call("ROUNDDOWN", x, d), `ROUNDDOWN(${x};${d})`).toBe(value(q));
      }
    });

    it("FLOOR and CEILING never land on the wrong side of N", () => {
      const next = rng(33);
      for (let i = 0; i < 40_000; i++) {
        const n = (next(2_000_000_000) + 1) * 10 ** (next(9) - 4) + next(1000) / 997;
        const s = (next(1_000_000) + 1) / 10 ** (next(9) + 1);
        const floor = call("FLOOR", n, s);
        const ceiling = call("CEILING", n, s);
        expect((floor as number) <= n || canon(floor as number) === canon(n), `FLOOR(${n};${s}) is ${floor}`).toBe(true);
        expect((ceiling as number) >= n || canon(ceiling as number) === canon(n), `CEILING(${n};${s}) is ${ceiling}`).toBe(true);
      }
      expect(call("FLOOR", 975773968473.4044, 0.0014989276193277724) as number).toBeLessThanOrEqual(snap(975773968473.4044));
      expect(call("CEILING", 82892905520.995, 0.002704029709915775) as number).toBeGreaterThanOrEqual(snap(82892905520.995));
      expect(call("FLOOR", 83596583.37993613, 0.000003874367024819915) as number).toBeLessThanOrEqual(snap(83596583.37993613));
    });

    it("MOD's result is always below its divisor under canon", () => {
      const next = rng(34);
      for (let i = 0; i < 40_000; i++) {
        const a = (next(2_000_000) - 1_000_000) * 10 ** (next(40) - 25);
        const b = ((next(1_000_000) + 1) / 7) * 10 ** (next(12) - 6);
        const r = call("MOD", a, b) as number;
        expect(canon(Math.abs(r)), `MOD(${a};${b})`).toBeLessThan(canon(b));
        expect(r, `MOD(${a};${b})`).toBeGreaterThanOrEqual(0);
      }
    });

    it("MOD matches an exact decimal reference, with the divisor's sign", () => {
      const next = rng(32);
      for (let i = 0; i < 4000; i++) {
        const a = BigInt(next(2_000_000) - 1_000_000);
        const b = BigInt(next(20_000) - 10_000) || 7n;
        let r = a % b;
        if (r !== 0n && r < 0n !== b < 0n) r += b;
        expect(call("MOD", Number(`${a}e-2`), Number(`${b}e-2`))).toBe(r === 0n ? 0 : Number(`${r}e-2`));
      }
    });
  });

  describe("negative", () => {
    it.each(MUTANTS)("the vectors catch this mutant: %s", (_name, file, from, to) => {
      expect(failures(load(file, from, to))).toBeGreaterThan(0);
    });

    it("the unmodified source passes the same check", () => {
      expect(failures(load("operators", "const invalid", "const invalid"))).toBe(0);
    });

    it("never uses a platform date, locale or math shortcut", () => {
      for (const file of ["calendar", "convert", "operators", "functions-math"]) {
        const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
        expect(code, file).not.toMatch(/\bDate\b(?!Value|Time|Context)|\bIntl\b|Temporal|localeCompare|toLocale|Math\.(pow|exp|log|expm1|cbrt|hypot)|\*\*/);
      }
    });

    it("reports a domain error even with an unusual argument", () => {
      expect(call("SQRT", -1e-300)).toStrictEqual(errorValue("#NUM!"));
      expect(call("LN", Number.MIN_VALUE)).toBeLessThan(0);
      expect(call("LOG", 2, 1)).toStrictEqual(errorValue("#NUM!"));
      expect(call("ROUND", 1, 2 ** 53)).toStrictEqual(errorValue("#NUM!"));
    });

    it("an Error in any position wins over a conversion failure", () => {
      for (const name of ["ROUND", "MOD", "POWER", "LOG", "CEILING"]) expect(call(name, "a", errorValue("#N/A"))).toStrictEqual(errorValue("#N/A"));
    });
  });

  describe("edge cases", () => {
    it("no numeric result is negative zero", () => {
      for (const c of vectors.operators) noNegativeZero(arithmetic(c[0], c[1], c[2], context));
      for (const c of vectors.functions) noNegativeZero(MATH_FUNCTIONS.get(c[0])!(c[1]));
      for (const value of [negate(0), negate(EMPTY), percent(-0), call("ROUND", -0.4), call("ROUNDDOWN", -0.5), call("TRUNC", -0.5), call("CEILING", -0.5), call("MOD", -2, 2), call("INT", -0)]) noNegativeZero(value);
    });

    it("the date range is inclusive at both ends", () => {
      expect(arithmetic("+", { t: "date", days: MAX_DAY - 1 }, 1, context)).toStrictEqual({ t: "date", days: MAX_DAY });
      expect(arithmetic("-", { t: "date", days: MIN_DAY + 1 }, 1, context)).toStrictEqual({ t: "date", days: MIN_DAY });
      expect(arithmetic("+", { t: "datetime", ms: MAX_INSTANT - 1 }, 1 / 86_400_000, context)).toStrictEqual({ t: "datetime", ms: MAX_INSTANT });
      expect(arithmetic("-", { t: "datetime", ms: MIN_INSTANT + 1 }, 1 / 86_400_000, context)).toStrictEqual({ t: "datetime", ms: MIN_INSTANT });
    });

    it("handles leap days and century rules", () => {
      expect(civilFromDays(19782)).toEqual({ year: 2024, month: 2, day: 29 });
      expect(formatDay(-25508)).toBe("1900-03-01");
      expect(formatDay(11016)).toBe("2000-02-29");
      expect(civilFromDays(MIN_DAY)).toEqual({ year: 1, month: 1, day: 1 });
      expect(civilFromDays(MAX_DAY)).toEqual({ year: 9999, month: 12, day: 31 });
    });

    it("formats zone offsets, including seconds, and refuses a local date out of range", () => {
      expect(formatInstant(0, 0)).toBe("1970-01-01T00:00:00.000+00:00");
      expect(formatInstant(1, 19_800)).toBe("1970-01-01T05:30:00.001+05:30");
      expect(formatInstant(0, -17_762)).toBe("1969-12-31T19:03:58.000-04:56:02");
      expect(formatInstant(MAX_INSTANT, 3600)).toBeNull();
      expect(formatInstant(MIN_INSTANT, -3600)).toBeNull();
      expect(formatInstant(MAX_INSTANT, 0)).toBe("9999-12-31T23:59:59.999+00:00");
      expect(formatInstant(MIN_INSTANT, 0)).toBe("0001-01-01T00:00:00.000+00:00");
      expect(formatInstant(0, 3599)).toBe("1970-01-01T00:59:59.000+00:59:59");
      expect(formatInstant(0, -7199)).toBe("1969-12-31T22:00:01.000-01:59:59");
    });

    it("number text switches form at its exact boundaries", () => {
      expect(numberToText(999999999999999000000)).toBe("999999999999999000000");
      expect(numberToText(999999999999999900000)).toBe("1E+21");
      expect(numberToText(1e21)).toBe("1E+21");
      expect(numberToText(-1e21)).toBe("-1E+21");
      expect(numberToText(0.000001)).toBe("0.000001");
      expect(numberToText(9.99e-7)).toBe("9.99E-7");
      expect(numberToText(0)).toBe("0");
      expect(numberToText(-0)).toBe("0");
    });

    it("an empty argument is Empty, and never takes a default", () => {
      expect(call("ROUND", 1.5, EMPTY)).toBe(2);
      expect(call("CEILING", 2.5, EMPTY)).toBe(0);
      expect(call("LOG", 8, EMPTY)).toStrictEqual(errorValue("#NUM!"));
      expect(call("CEILING", 2.5, 1, EMPTY)).toBe(3);
    });

    it("a tagged whole-number argument is 0, while a tagged Number argument blanks the result", () => {
      expect(call("ROUND", 1.5, DATE_EMPTY)).toBe(2);
      expect(call("ROUND", DATE_EMPTY, 2)).toBe(DATE_EMPTY);
      expect(call("CEILING", -2.5, -1, DATE_EMPTY)).toBe(-2);
    });

    it("MOD handles a huge quotient, noise and non-terminating values", () => {
      expect(call("MOD", 1e308, 1e-300)).toBe(0);
      expect(call("MOD", 1 / 3, 1 / 3)).toBe(0);
      expect(call("MOD", 5e-324, 1)).toBe(5e-324);
      expect(call("MOD", -5e-324, 1)).toBe(0);
      expect(call("MOD", 2 / 3, 1 / 3)).toBe(0);
    });

    it("rounding handles extreme digit counts", () => {
      expect(call("ROUND", 1.5, 400)).toBe(1.5);
      expect(call("ROUND", 1.5, -400)).toBe(0);
      expect(call("ROUNDUP", 1.5, -400)).toStrictEqual(errorValue("#NUM!"));
      expect(call("ROUNDDOWN", 1.5, -400)).toBe(0);
    });

    it("leaves no state between calls", () => {
      const first = show(vectors.functions.map((c) => MATH_FUNCTIONS.get(c[0])!(c[1])));
      call("ROUND", 1, 2 ** 53);
      expect(show(vectors.functions.map((c) => MATH_FUNCTIONS.get(c[0])!(c[1])))).toBe(first);
    });
  });
});
