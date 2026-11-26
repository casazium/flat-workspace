import { formatDay, formatInstant } from "./calendar.ts";
import type { FuelKind } from "./fuel.ts";
import { canon, snap } from "./number.ts";
import { WORK } from "./work.ts";
import { errorValue, isError, type ErrorValue, type Value } from "./value.ts";

/** Conversions (design section 5). The zone arrives through this interface; the date step supplies the real one. */
export type DateContext = {
  /** The first valid instant of a day in the workspace zone. */
  promote(days: number): number;
  offsetSeconds(ms: number): number;
  /** Present inside a cell: functions whose work depends on their data charge through it before doing that work. */
  charge?(kind: FuelKind, units: number): void;
  /** Pays for text that fails the NFC quick check where it is normalized: the cell's meter, or `UNCHARGED` outside cells. */
  chargeComplex: ComplexCharge;
};

/**
 * What a normalization pays when its text fails the NFC quick check, before the slow path runs: `complexTextPer16` per
 * started block of 16 of the larger of its UTF-16 units and its decomposed code points, in blocks `nfc` counts, through
 * the cell's meter. Setup and views pass `UNCHARGED`. It is a required
 * argument, so no site inside a cell can run free by leaving it out.
 */
export type ComplexCharge = (blocks: number) => void;
export const UNCHARGED: ComplexCharge = () => {};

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

/**
 * An upper bound on the text a value becomes, measured without walking any text: UTF-16 length for Text, the longest
 * formatted length otherwise (24 for a Number, 5 for a Logical, 10 for a Date, 29 for a DateTime with its offset), and
 * each List item plus 2 for its separator. Fuel is charged on this before a value is converted.
 */
export function convertedSize(value: Value): number {
  if (typeof value === "string") return value.length;
  if (typeof value === "number") return 24;
  if (typeof value === "boolean") return 5;
  switch (value.t) {
    case "date":
      return 10;
    case "datetime":
      return 29;
    case "list": {
      let size = 0;
      for (const item of value.items) size += convertedSize(item) + 2;
      return size;
    }
    default:
      return 0;
  }
}

export function numberToText(x: number): string {
  return String(canon(x)).replace("e", "E");
}

export function toText(value: Value, context: DateContext): string | ErrorValue {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value.t === "date" || value.t === "datetime") WORK.textCodePoints += 29;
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
      WORK.listItems += value.items.length;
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
