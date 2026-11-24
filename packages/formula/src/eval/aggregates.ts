import { compareSortKeys, compareValues, isBlank } from "./compare.ts";
import type { DateContext } from "./convert.ts";
import { add, canon } from "./number.ts";
import { DATE_EMPTY, EMPTY, errorValue, isEmpty, isError, makeList, numberResult, type Scalar, type Value } from "./value.ts";

/** Aggregates, rollups and DB.HAS (design section 8). Arity is checked by the registry. */
export type AggregateArg = { value: Value; referenceLike: boolean };
export type AggregateFunction = (args: readonly AggregateArg[], context: DateContext) => Value;

type Item = { value: Scalar; referenceLike: boolean };

/** Lists flattened in order. List items count as reference-like. */
function flatten(args: readonly AggregateArg[]): Item[] {
  const items: Item[] = [];
  for (const arg of args) {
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

const numericAggregate = (compute: (numbers: number[]) => Value): AggregateFunction => (args) => {
  const numbers = numbersOf(flatten(args));
  return Array.isArray(numbers) ? compute(numbers) : (numbers as Value);
};

/** An overflow can't come back to a finite value, so checking the final total is the same as checking each step. */
function sum(numbers: readonly number[]): Value {
  let total = 0;
  for (const n of numbers) total = add(total, n);
  return numberResult(total);
}

function product(numbers: readonly number[]): Value {
  let total = 1;
  for (const n of numbers) total *= n;
  return numberResult(total);
}

function average(numbers: readonly number[]): Value {
  if (numbers.length === 0) return errorValue("#DIV/0!");
  const total = sum(numbers);
  return typeof total === "number" ? numberResult(total / numbers.length) : total;
}

function median(numbers: readonly number[]): Value {
  if (numbers.length === 0) return errorValue("#DIV/0!");
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return numberResult(sorted[middle]!);
  return numberResult(add(sorted[middle - 1]! / 2, sorted[middle]! / 2));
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
