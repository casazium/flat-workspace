import { civilFromDays, daysFromCivil, daysInMonth, MAX_DAY, MAX_INSTANT, MIN_DAY, MIN_INSTANT, MS_PER_DAY } from "./calendar.ts";
import { toNumber, toText, toWhole } from "./convert.ts";
import { DATE_EMPTY, errorValue, isEmpty, isError, type DateTimeValue, type DateValue, type ErrorValue, type Value } from "./value.ts";
import type { ZoneContext } from "./zone.ts";

/** The date function family (design section 6). Arity is checked by the registry. */
export type DateFunction = (args: readonly Value[], context: ZoneContext) => Value;
type DateLike = DateValue | DateTimeValue;

/** `date` needs a Date or DateTime; `field` is a whole number where Empty blanks the result; `count` is a whole number where Empty is 0. */
type Kind = "date" | "field" | "count";
type Parsed = (DateLike | number)[];

const outOfRange = () => errorValue("#NUM!");
const wrongType = () => errorValue("#VALUE!");
const isDateValue = (value: Value): value is DateLike => typeof value === "object" && (value.t === "date" || value.t === "datetime");
const positiveModulo = (value: number, by: number) => value - by * Math.floor(value / by);

/** Errors first, then Empty in a date or field, then type errors, in argument order. */
function parse(args: readonly Value[], kinds: readonly Kind[]): Parsed | Value {
  for (const arg of args) if (isError(arg)) return arg;
  for (let i = 0; i < args.length; i++) if (kinds[i] !== "count" && isEmpty(args[i]!)) return DATE_EMPTY;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (kinds[i] === "date" ? !isDateValue(arg) : typeof toNumber(arg) !== "number") return wrongType();
  }
  const parsed: Parsed = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (kinds[i] === "date") {
      parsed.push(arg as DateLike);
    } else {
      const whole = toWhole(arg);
      if (typeof whole !== "number") return whole;
      parsed.push(whole);
    }
  }
  return parsed;
}

function dateFunction(kinds: readonly Kind[], compute: (parsed: Parsed, context: ZoneContext, count: number) => Value): DateFunction {
  return (args, context) => {
    const parsed = parse(args, kinds);
    return Array.isArray(parsed) ? compute(parsed, context, args.length) : (parsed as Value);
  };
}

const localMs = (ms: number, context: ZoneContext) => ms + context.offsetSeconds(ms) * 1000;

/** The workspace-local calendar day, or `#NUM!` outside years 1 to 9999. */
function localDay(value: DateLike, context: ZoneContext): number | ErrorValue {
  if (value.t === "date") return value.days;
  const days = Math.floor(localMs(value.ms, context) / MS_PER_DAY);
  return days < MIN_DAY || days > MAX_DAY ? outOfRange() : days;
}

const dayResult = (days: number): Value => (days < MIN_DAY || days > MAX_DAY ? outOfRange() : { t: "date", days });

function onLocalDay(compute: (days: number, parsed: Parsed) => Value, extra: readonly Kind[] = []): DateFunction {
  return dateFunction(["date", ...extra], (parsed, context) => {
    const days = localDay(parsed[0] as DateLike, context);
    return typeof days === "number" ? compute(days, parsed) : days;
  });
}

function clockPart(unitMs: number, wrap: number): DateFunction {
  return dateFunction(["date"], ([value], context) => {
    const date = value as DateLike;
    if (date.t === "date") return 0;
    const days = localDay(date, context);
    if (typeof days !== "number") return days;
    const rest = localMs(date.ms, context) - days * MS_PER_DAY;
    return Math.floor(rest / unitMs) % wrap;
  });
}

const floorDivide = (a: bigint, b: bigint) => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};

/** Months normalize first, then days overflow, in exact arithmetic so huge fields can cancel. */
function daysFromFields(year: number, month: number, day: number): bigint {
  const months = BigInt(year) * 12n + BigInt(month) - 1n;
  const y = floorDivide(months, 12n);
  const m = months - y * 12n;
  const era = floorDivide(y, 400n);
  return era * 146097n + BigInt(daysFromCivil(Number(y - era * 400n), Number(m) + 1, 1)) + BigInt(day) - 1n;
}

function weekday(days: number, type: number): Value {
  const sundayBased = positiveModulo(days + 4, 7);
  if (type === 1) return sundayBased + 1;
  if (type === 2) return positiveModulo(sundayBased - 1, 7) + 1;
  if (type === 3) return positiveModulo(sundayBased - 1, 7);
  if (type >= 11 && type <= 17) return positiveModulo(sundayBased - ((type - 10) % 7), 7) + 1;
  return outOfRange();
}

function isoWeek(days: number): number {
  const thursday = days - positiveModulo(days + 3, 7) + 3;
  const { year } = civilFromDays(thursday);
  return Math.floor((thursday - daysFromCivil(year, 1, 1)) / 7) + 1;
}

/** The first or last valid month shift; beyond this no result can be in range. */
const MAX_MONTH_SHIFT = 12 * 10_000;

function shiftMonths(days: number, n: number, toMonthEnd: boolean): Value {
  if (Math.abs(n) > MAX_MONTH_SHIFT) return outOfRange();
  const { year, month, day } = civilFromDays(days);
  const months = year * 12 + month - 1 + n;
  const y = Math.floor(months / 12);
  const m = months - y * 12 + 1;
  const last = daysInMonth(y, m);
  return dayResult(daysFromCivil(y, m, toMonthEnd ? last : Math.min(day, last)));
}

const DATE_TEXT = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:[0-9]{2}(?::[0-9]{2})?)?)?$/;

function dateValue(value: Value, context: ZoneContext): Value {
  if (isError(value)) return value;
  const text = toText(value, context);
  if (typeof text !== "string") return text;
  const match = DATE_TEXT.exec(text);
  if (match === null) return wrongType();
  // Fractional seconds are validated by the pattern but can never change the local date, since offsets are whole seconds.
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return wrongType();
  const hour = Number(hourText ?? 0);
  const minute = Number(minuteText ?? 0);
  const second = Number(secondText ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return wrongType();
  const written = daysFromCivil(year, month, day);
  if (written < MIN_DAY || written > MAX_DAY) return outOfRange();
  if (offsetText === undefined) return dayResult(written);
  let offsetSeconds = 0;
  if (offsetText !== "Z") {
    const [h, m, s = "0"] = offsetText.slice(1).split(":") as [string, string, string?];
    if (Number(m) > 59 || Number(s) > 59) return wrongType();
    offsetSeconds = (Number(h) * 3600 + Number(m) * 60 + Number(s)) * (offsetText.startsWith("-") ? -1 : 1);
    if (Math.abs(offsetSeconds) > 18 * 3600) return wrongType();
  }
  const instant = written * MS_PER_DAY + hour * 3_600_000 + minute * 60_000 + second * 1000 - offsetSeconds * 1000;
  return dayResult(Math.floor(localMs(instant, context) / MS_PER_DAY));
}

function dateTime(parsed: Parsed, context: ZoneContext): Value {
  const [year, month, day, hour = 0, minute = 0, second = 0] = parsed as number[];
  const local = daysFromFields(year!, month!, day!) * BigInt(MS_PER_DAY) + BigInt(hour) * 3_600_000n + BigInt(minute) * 60_000n + BigInt(second) * 1000n;
  if (local < BigInt(MIN_DAY) * BigInt(MS_PER_DAY) || local >= BigInt(MAX_DAY + 1) * BigInt(MS_PER_DAY)) return outOfRange();
  const ms = context.resolveLocal(Number(local));
  return ms < MIN_INSTANT || ms > MAX_INSTANT ? outOfRange() : { t: "datetime", ms };
}

export const DATE_FUNCTIONS: ReadonlyMap<string, DateFunction> = new Map<string, DateFunction>([
  [
    "DATE",
    dateFunction(["field", "field", "field"], ([y, m, d]) => {
      const days = daysFromFields(y as number, m as number, d as number);
      return days < BigInt(MIN_DAY) || days > BigInt(MAX_DAY) ? outOfRange() : { t: "date", days: Number(days) };
    }),
  ],
  ["DATEVALUE", (args, context) => dateValue(args[0]!, context)],
  ["DAY", onLocalDay((days) => civilFromDays(days).day)],
  [
    "DAYS",
    dateFunction(["date", "date"], ([end, start], context) => {
      const last = localDay(end as DateLike, context);
      if (typeof last !== "number") return last;
      const first = localDay(start as DateLike, context);
      return typeof first === "number" ? last - first : first;
    }),
  ],
  ["DB.DATEONLY", onLocalDay((days) => ({ t: "date", days }))],
  ["DB.DATETIME", dateFunction(["field", "field", "field", "field", "field", "field"], dateTime)],
  ["EDATE", onLocalDay((days, parsed) => shiftMonths(days, parsed[1] as number, false), ["count"])],
  ["EOMONTH", onLocalDay((days, parsed) => shiftMonths(days, parsed[1] as number, true), ["count"])],
  ["HOUR", clockPart(3_600_000, 24)],
  ["ISOWEEKNUM", onLocalDay(isoWeek)],
  ["MINUTE", clockPart(60_000, 60)],
  ["MONTH", onLocalDay((days) => civilFromDays(days).month)],
  ["NOW", (_args, context) => ({ t: "datetime", ms: context.nowUtcMs })],
  ["SECOND", clockPart(1000, 60)],
  [
    "TODAY",
    (_args, context) => {
      const days = localDay({ t: "datetime", ms: context.nowUtcMs }, context);
      return typeof days === "number" ? { t: "date", days } : days;
    },
  ],
  [
    "WEEKDAY",
    dateFunction(["date", "count"], ([value, type], context, count) => {
      const days = localDay(value as DateLike, context);
      return typeof days === "number" ? weekday(days, count < 2 ? 1 : (type as number)) : days;
    }),
  ],
  ["YEAR", onLocalDay((days) => civilFromDays(days).year)],
]);
