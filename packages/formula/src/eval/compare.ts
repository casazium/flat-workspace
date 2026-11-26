import { UNCHARGED, type DateContext } from "./convert.ts";
import { canon } from "./number.ts";
import { foldKey } from "./unicode.ts";
import { WORK } from "./work.ts";
import { errorValue, isError, type DateTimeValue, type DateValue, type ErrorValue, type Value } from "./value.ts";
import { ERROR_CODES } from "../tree.ts";

/**
 * Comparison (design section 7): the operators, the sort key and the group key are separate definitions. Text is
 * compared by its folded key, code point by code point.
 */
export type CompareOp = "=" | "<>" | "<" | ">" | "<=" | ">=";

type DateLike = DateValue | DateTimeValue;
const isDateOrTime = (value: Value): value is DateLike => typeof value === "object" && (value.t === "date" || value.t === "datetime");

/** Empty, or Text `""`, which compares as Empty. */
export const isBlank = (value: Value) => value === "" || (typeof value === "object" && value.t === "empty");

/** Compares well-formed text by code point. Plain `<` compares UTF-16 units, which puts U+FFFF after U+10000. */
export function compareCodePoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xSurrogate = x >= 0xd800 && x <= 0xdfff;
    const ySurrogate = y >= 0xd800 && y <= 0xdfff;
    if (xSurrogate !== ySurrogate) return xSurrogate ? 1 : -1;
    return x - y;
  }
  return a.length - b.length;
}

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);
const instantOfValue = (value: DateLike, context: DateContext) => (value.t === "date" ? context.promote(value.days) : value.ms);

function applyOrder(op: CompareOp, order: number): boolean {
  switch (op) {
    case "=":
      return order === 0;
    case "<>":
      return order !== 0;
    case "<":
      return order < 0;
    case ">":
      return order > 0;
    case "<=":
      return order <= 0;
    case ">=":
      return order >= 0;
  }
}

/** The comparison operators. The result is a Logical, or an Error. */
export function compareValues(op: CompareOp, a: Value, b: Value, context: DateContext): boolean | ErrorValue {
  if (isError(a)) return a;
  if (isError(b)) return b;
  for (const side of [a, b]) {
    if (typeof side !== "object" || side.t !== "list") continue;
    const error = side.items.find(isError);
    if (error !== undefined) return error as ErrorValue;
  }
  const blankA = isBlank(a);
  const blankB = isBlank(b);
  if (blankA || blankB) {
    if (op === "=") return blankA && blankB;
    if (op === "<>") return !(blankA && blankB);
    return false;
  }
  const equality = op === "=" || op === "<>";
  const listA = typeof a === "object" && a.t === "list";
  const listB = typeof b === "object" && b.t === "list";
  if (listA || listB) {
    if (!equality) return errorValue("#VALUE!");
    if (!(listA && listB)) return op === "<>";
    WORK.listItems += Math.min(a.items.length, b.items.length);
    for (let i = 0; i < Math.min(a.items.length, b.items.length); i++) {
      const same = compareValues("=", a.items[i]!, b.items[i]!, context);
      if (typeof same !== "boolean") return same;
      if (!same) return op === "<>";
    }
    return (a.items.length === b.items.length) === (op === "=");
  }
  let order: number;
  if (typeof a === "number" && typeof b === "number") order = sign(canon(a) - canon(b));
  else if (typeof a === "string" && typeof b === "string") order = sign(compareCodePoints(foldKey(a, context.chargeComplex), foldKey(b, context.chargeComplex)));
  else if (typeof a === "boolean" && typeof b === "boolean") order = Number(a) - Number(b);
  else if (isDateOrTime(a) && isDateOrTime(b)) {
    if (a.t !== b.t && equality) return op === "<>";
    order = a.t === "date" && b.t === "date" ? sign(a.days - b.days) : sign(instantOfValue(a, context) - instantOfValue(b, context));
  } else {
    if (equality) return op === "<>";
    return errorValue("#VALUE!");
  }
  return applyOrder(op, order);
}

/** Number < Text < Logical < Date/DateTime < List < Error; Empty is placed by the caller. */
function rank(value: Value): number {
  if (typeof value === "number") return 0;
  if (typeof value === "string") return 1;
  if (typeof value === "boolean") return 2;
  switch (value.t) {
    case "date":
    case "datetime":
      return 3;
    case "list":
      return 4;
    case "error":
      return 5;
    case "empty":
      return 6;
  }
}

/** A sort key's parts that are expensive to compute, prepared once per row. */
type Keyed = { value: Value; text: string | null; items: Keyed[] | null };
const keyed = (value: Value): Keyed => ({
  value,
  // Sort keys are built for views, outside any cell.
  text: typeof value === "string" ? foldKey(value, UNCHARGED) : null,
  items: typeof value === "object" && value.t === "list" ? value.items.map(keyed) : null,
});

/** Ascending sort-key order of two values that aren't blank. Zero means the same group. */
function compareKeys(a: Keyed, b: Keyed, context: DateContext): number {
  const x = a.value;
  const y = b.value;
  const rankX = isBlank(x) ? 6 : rank(x);
  const rankY = isBlank(y) ? 6 : rank(y);
  if (rankX !== rankY) return rankX - rankY;
  if (rankX === 6) return 0;
  if (typeof x === "number" && typeof y === "number") return sign(canon(x) - canon(y));
  if (typeof x === "string") return sign(compareCodePoints(a.text!, b.text!));
  if (typeof x === "boolean") return Number(x) - Number(y as boolean);
  const p = x as Exclude<Value, number | string | boolean>;
  const q = y as Exclude<Value, number | string | boolean>;
  if (isDateOrTime(p) && isDateOrTime(q)) {
    const byInstant = sign(instantOfValue(p, context) - instantOfValue(q, context));
    if (byInstant !== 0) return byInstant;
    if (p.t !== q.t) return p.t === "date" ? -1 : 1;
    return p.t === "date" ? sign(p.days - (q as DateValue).days) : 0;
  }
  if (p.t === "list" && q.t === "list") {
    for (let i = 0; i < Math.min(p.items.length, q.items.length); i++) {
      const order = compareKeys(a.items![i]!, b.items![i]!, context);
      if (order !== 0) return order;
    }
    return sign(p.items.length - q.items.length);
  }
  if (p.t === "error" && q.t === "error") return ERROR_CODES.indexOf(p.code) - ERROR_CODES.indexOf(q.code);
  return 0;
}

/** The section 7 sort-key order, ascending, ignoring blanks' placement. Exported for MIN, MAX and tests. */
export const compareSortKeys = (a: Value, b: Value, context: DateContext) => compareKeys(keyed(a), keyed(b), context);

export type SortRow = { rowId: string; value: Value };

/** Row ids in view order. Blanks are last in both directions; ties fall back to ascending row id in UTF-16 order. */
export function sortRows(rows: readonly SortRow[], descending: boolean, context: DateContext): string[] {
  const prepared = rows.map((row) => ({ rowId: row.rowId, key: keyed(row.value), blank: isBlank(row.value) }));
  prepared.sort((a, b) => {
    WORK.sortCompares++;
    if (a.blank !== b.blank) return a.blank ? 1 : -1;
    const order = a.blank ? 0 : compareKeys(a.key, b.key, context);
    if (order !== 0) return descending ? -order : order;
    return a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0;
  });
  return prepared.map((row) => row.rowId);
}

export type Group = { label: Value; rowIds: string[] };

/** Groups in sort order. Each group's label is the value of its first row in that order. */
export function groupRows(rows: readonly SortRow[], descending: boolean, context: DateContext): Group[] {
  const byId = new Map(rows.map((row) => [row.rowId, row.value]));
  const groups: Group[] = [];
  for (const rowId of sortRows(rows, descending, context)) {
    const value = byId.get(rowId)!;
    const last = groups[groups.length - 1];
    const same = last !== undefined && (isBlank(last.label) ? isBlank(value) : !isBlank(value) && compareSortKeys(last.label, value, context) === 0);
    if (same) last.rowIds.push(rowId);
    else groups.push({ label: value, rowIds: [rowId] });
  }
  return groups;
}
