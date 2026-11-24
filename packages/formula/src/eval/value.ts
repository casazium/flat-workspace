import type { ErrorCode } from "../tree.ts";
import { WORK } from "./work.ts";

/** Runtime values and cell states (semantics design, sections 1 and 9a). */

export const REASON_CODES = ["cycle", "depth", "deleted", "disabled", "fuel", "list-limit"] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const MAX_LIST_ITEMS = 10_000;

/** `days` counts from 1970-01-01. */
export type DateValue = { readonly t: "date"; readonly days: number };
/** `ms` is a UTC instant in whole milliseconds. */
export type DateTimeValue = { readonly t: "datetime"; readonly ms: number };
export type EmptyValue = { readonly t: "empty"; readonly date: boolean };
export type ErrorValue = { readonly t: "error"; readonly code: ErrorCode; readonly reason?: ReasonCode };
export type Scalar = number | string | boolean | DateValue | DateTimeValue | EmptyValue | ErrorValue;
export type ListValue = { readonly t: "list"; readonly items: readonly Scalar[] };
export type Value = Scalar | ListValue;

export type Cell =
  | { kind: "value"; value: Value; fuel: number }
  | { kind: "error"; error: ErrorCode; reason?: ReasonCode; fuel: number }
  | { kind: "notAvailable" }
  | { kind: "updateRequired" }
  | { kind: "calculating" };

/** Thrown when a cell runs out of fuel. It aborts the whole cell, so no function inside the cell can observe it. */
export class CellFuelExhausted extends Error {
  readonly total: number;

  constructor(total: number) {
    super("cell fuel exhausted");
    this.total = total;
  }
}

export const EMPTY: EmptyValue = Object.freeze({ t: "empty", date: false });
export const DATE_EMPTY: EmptyValue = Object.freeze({ t: "empty", date: true });

export function errorValue(code: ErrorCode, reason?: ReasonCode): ErrorValue {
  return reason === undefined ? { t: "error", code } : { t: "error", code, reason };
}

export const isError = (value: Value): value is ErrorValue => typeof value === "object" && value.t === "error";
export const isEmpty = (value: Value): value is EmptyValue => typeof value === "object" && value.t === "empty";

/** The result of a numeric operation: overflow is `#NUM!`, and `-0` becomes 0. */
export function numberResult(x: number): number | ErrorValue {
  if (!Number.isFinite(x)) return errorValue("#NUM!");
  return x === 0 ? 0 : x;
}

/**
 * Builds a List: empty items are dropped, no items is Empty (date-tagged if a dropped item was), and more than the
 * cap is never truncated. Callers pass scalars already normalized at their boundary.
 */
export function makeList(items: readonly Scalar[]): ListValue | EmptyValue | ErrorValue {
  WORK.listItems += items.length;
  const kept = items.filter((item) => item !== "" && !(typeof item === "object" && item.t === "empty"));
  if (kept.length === 0) return items.some((item) => typeof item === "object" && item.t === "empty" && item.date) ? DATE_EMPTY : EMPTY;
  if (kept.length > MAX_LIST_ITEMS) return errorValue("#VALUE!", "list-limit");
  return { t: "list", items: kept };
}
