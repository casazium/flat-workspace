import { formatDay, formatInstant } from "./calendar.ts";
import { canon, snap } from "./number.ts";
import { errorValue, isError, type ErrorValue, type Value } from "./value.ts";

/** Conversions (design section 5). The zone arrives through this interface; the date step supplies the real one. */
export type DateContext = {
  /** The first valid instant of a day in the workspace zone. */
  promote(days: number): number;
  offsetSeconds(ms: number): number;
};

const notConvertible = () => errorValue("#VALUE!");

export function toNumber(value: Value): number | ErrorValue {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") return notConvertible();
  if (value.t === "error") return value;
  return value.t === "empty" ? 0 : notConvertible();
}

/** A whole-number argument: snapped, truncated toward zero, and `#NUM!` outside the safe range. */
export function toWhole(value: Value): number | ErrorValue {
  const n = toNumber(value);
  if (typeof n !== "number") return n;
  const whole = Math.trunc(snap(n));
  if (!Number.isSafeInteger(whole)) return errorValue("#NUM!");
  return whole === 0 ? 0 : whole;
}

export function toLogical(value: Value): boolean | ErrorValue {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return notConvertible();
  if (value.t === "error") return value;
  return value.t === "empty" ? false : notConvertible();
}

export function numberToText(x: number): string {
  return String(canon(x)).replace("e", "E");
}

export function toText(value: Value, context: DateContext): string | ErrorValue {
  if (typeof value === "string") return value;
  if (typeof value === "number") return numberToText(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  switch (value.t) {
    case "error":
      return value;
    case "empty":
      return "";
    case "date":
      return formatDay(value.days);
    case "datetime":
      return formatInstant(value.ms, context.offsetSeconds(value.ms)) ?? errorValue("#NUM!");
    case "list": {
      const firstError = value.items.find(isError);
      if (firstError !== undefined) return firstError as ErrorValue;
      const parts: string[] = [];
      for (const item of value.items) {
        const text = toText(item, context);
        if (typeof text !== "string") return text;
        parts.push(text);
      }
      return parts.join(", ");
    }
  }
}
