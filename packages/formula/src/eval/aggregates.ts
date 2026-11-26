import { compareSortKeys, compareValues, isBlank } from "./compare.ts";
import type { DateContext } from "./convert.ts";
import { add, canon } from "./number.ts";
import { foldKey } from "./unicode.ts";
import { WORK } from "./work.ts";
import { DATE_EMPTY, EMPTY, errorValue, isEmpty, isError, makeList, numberResult, type Scalar, type Value } from "./value.ts";

/** Aggregates, rollups and DB.HAS (design section 8). Arity is checked by the registry. */
export type AggregateArg = { value: Value; referenceLike: boolean };
export type AggregateFunction = (args: readonly AggregateArg[], context: DateContext) => Value;

type Item = { value: Scalar; referenceLike: boolean };

/** Lists flattened in order. List items count as reference-like. */
function flatten(args: readonly AggregateArg[]): Item[] {
  const items: Item[] = [];
  for (const arg of args) {
    if (typeof arg.value === "object" && arg.value.t === "list") WORK.listItems += arg.value.items.length;
    if (typeof arg.value === "object" && arg.value.t === "list") for (const item of arg.value.items) items.push({ value: item, referenceLike: true });
    else items.push({ value: arg.value as Scalar, referenceLike: arg.referenceLike });
  }
  return items;
}

const firstItemError = (items: readonly Item[]) => items.find((item) => isError(item.value))?.value;
const isDateItem = (value: Value) => typeof value === "object" && (value.t === "date" || value.t === "datetime");

/** The Numbers SUM, AVERAGE, PRODUCT and MEDIAN use, or the first type error. */
function numbersOf(items: readonly Item[]): number[] | Value {
  const error = firstItemError(items);
  if (error !== undefined) return error;
  const numbers: number[] = [];
  for (const { value, referenceLike } of items) {
    if (typeof value === "number") numbers.push(value);
    else if (isBlank(value) || referenceLike) continue;
    else if (typeof value === "boolean") numbers.push(value ? 1 : 0);
    else return errorValue("#VALUE!");
  }
  return numbers;
}

const numericAggregate = (compute: (numbers: number[], context: DateContext) => Value): AggregateFunction => (args, context) => {
  const numbers = numbersOf(flatten(args));
  return Array.isArray(numbers) ? compute(numbers, context) : (numbers as Value);
};

/**
 * An addition takes the exact decimal path unless both sides are safe integers, so it pays `nonIntegerAdd` then,
 * decided from its inputs before it runs. After one decimal the running total is one, so later integers pay too.
 */
function chargedAdd(a: number, b: number, context: DateContext): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) context.charge?.("nonIntegerAdd", 1);
  return add(a, b);
}

/** An overflow can't come back to a finite value, so checking the final total is the same as checking each step. */
function sum(numbers: readonly number[], context: DateContext): Value {
  let total = 0;
  for (const n of numbers) total = chargedAdd(total, n, context);
  return numberResult(total);
}

function product(numbers: readonly number[]): Value {
  let total = 1;
  for (const n of numbers) total *= n;
  return numberResult(total);
}

function average(numbers: readonly number[], context: DateContext): Value {
  if (numbers.length === 0) return errorValue("#DIV/0!");
  const total = sum(numbers, context);
  return typeof total === "number" ? numberResult(total / numbers.length) : total;
}

function median(numbers: readonly number[], context: DateContext): Value {
  if (numbers.length === 0) return errorValue("#DIV/0!");
  // Sorting costs n log n comparisons, each a fraction of a list item's walk: pay one `sortStep` per 4 bits of n, per
  // value, before sorting.
  let bits = 1;
  for (let power = 2; power <= numbers.length; power *= 2) bits++;
  context.charge?.("sortStep", numbers.length * Math.ceil(bits / 4));
  const sorted = [...numbers].sort((a, b) => {
    WORK.sortCompares++;
    return a - b;
  });
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return numberResult(sorted[middle]!);
  return numberResult(chargedAdd(sorted[middle - 1]! / 2, sorted[middle]! / 2, context));
}

/** MIN or MAX: Numbers by canon or dates by sort key, never both, keeping the first on a tie. */
function extreme(largest: boolean): AggregateFunction {
  return (args, context) => {
    const items = flatten(args);
    const error = firstItemError(items);
    if (error !== undefined) return error;
    let best: Value | null = null;
    let sawNumber = false;
    let sawDate = false;
    for (const { value, referenceLike } of items) {
      let candidate: Value;
      if (typeof value === "number") candidate = value;
      else if (isDateItem(value)) candidate = value;
      else if (isBlank(value)) continue;
      else if (referenceLike) continue;
      else if (typeof value === "boolean") candidate = value ? 1 : 0;
      else return errorValue("#VALUE!");
      if (typeof candidate === "number") sawNumber = true;
      else sawDate = true;
      if (sawNumber && sawDate) return errorValue("#VALUE!");
      if (best === null) {
        best = candidate;
        continue;
      }
      const order = typeof candidate === "number" ? canon(candidate) - canon(best as number) : compareSortKeys(candidate, best, context);
      if (largest ? order > 0 : order < 0) best = candidate;
    }
    if (best !== null) return best;
    const tagged = args.some((arg) => isEmpty(arg.value) && arg.value.date);
    return tagged ? DATE_EMPTY : EMPTY;
  };
}

const counter = (counts: (value: Scalar) => boolean): AggregateFunction => (args) => flatten(args).filter((item) => counts(item.value)).length;

export const AGGREGATE_FUNCTIONS: ReadonlyMap<string, AggregateFunction> = new Map<string, AggregateFunction>([
  ["AVERAGE", numericAggregate(average)],
  ["COUNT", counter((value) => typeof value === "number")],
  ["COUNTA", counter((value) => !isBlank(value))],
  ["COUNTBLANK", (args) => (isBlank(args[0]!.value) ? 1 : 0)],
  ["MAX", extreme(true)],
  ["MEDIAN", numericAggregate(median)],
  ["MIN", extreme(false)],
  ["PRODUCT", numericAggregate(product)],
  ["SUM", numericAggregate(sum)],
]);

/** DB.HAS(list; x): whether any item `=` x. */
export function has(list: Value, x: Value, context: DateContext): Value {
  if (isError(list)) return list;
  if (isError(x)) return x;
  const items = typeof list === "object" && list.t === "list" ? list.items : isBlank(list) ? [] : [list as Scalar];
  const error = items.find(isError);
  if (error !== undefined) return error;
  if (typeof x === "object" && x.t === "list") return x.items.find(isError) ?? errorValue("#VALUE!");
  // Text is folded once, not once per item. A non-blank Text equals only Text with the same key.
  if (typeof x === "string" && x !== "") {
    const key = foldKey(x, context.chargeComplex);
    for (const item of items) if (typeof item === "string" && item !== "" && foldKey(item, context.chargeComplex) === key) return true;
    return false;
  }
  if (typeof list === "object" && list.t === "list") WORK.listItems += items.length;
  for (const item of items) if (compareValues("=", item, x, context) === true) return true;
  return false;
}

export type RollupKind = "count" | "sum" | "average" | "min" | "max" | "showAll";

/** A rollup over the related rows' target values, in the relation's stored order. */
export function rollup(kind: RollupKind, values: readonly Value[], dateTargeted: boolean, context: DateContext): Value {
  if (kind === "count") return values.length;
  const args = values.map((value) => ({ value, referenceLike: true }));
  if (kind === "showAll") {
    const items = flatten(args);
    const error = firstItemError(items);
    if (error !== undefined) return error;
    const list = makeList(items.map((item) => item.value));
    return dateTargeted && isEmpty(list) ? DATE_EMPTY : list;
  }
  const name = kind === "sum" ? "SUM" : kind === "average" ? "AVERAGE" : kind === "min" ? "MIN" : "MAX";
  const value = AGGREGATE_FUNCTIONS.get(name)!(args, context);
  return dateTargeted && isEmpty(value) ? DATE_EMPTY : value;
}
