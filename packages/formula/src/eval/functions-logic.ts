import { toLogical, toWhole } from "./convert.ts";
import { errorValue, isEmpty, isError, type Value } from "./value.ts";

/** Logic and information functions (design section 9). Arity is checked by the registry. */
export type EagerFunction = (args: readonly Value[]) => Value;
/** A lazy function receives thunks, so a branch it doesn't take is never evaluated or charged. */
export type LazyFunction = (args: readonly (() => Value)[]) => Value;

function logicals(args: readonly Value[]): boolean[] | Value {
  for (const arg of args) if (isError(arg)) return arg;
  const out: boolean[] = [];
  for (const arg of args) {
    const logical = toLogical(arg);
    if (typeof logical !== "boolean") return logical;
    out.push(logical);
  }
  return out;
}

const combine = (compute: (values: boolean[]) => boolean): EagerFunction => (args) => {
  const values = logicals(args);
  return Array.isArray(values) ? compute(values) : (values as Value);
};

const inspect = (test: (value: Value) => boolean): EagerFunction => (args) => test(args[0]!);
const isText = (value: Value) => typeof value === "string";

export const LOGIC_FUNCTIONS: ReadonlyMap<string, EagerFunction> = new Map<string, EagerFunction>([
  ["AND", combine((values) => values.every(Boolean))],
  ["FALSE", () => false],
  ["ISBLANK", inspect(isEmpty)],
  ["ISERR", inspect((value) => isError(value) && value.code !== "#N/A")],
  ["ISERROR", inspect(isError)],
  ["ISLOGICAL", inspect((value) => typeof value === "boolean")],
  ["ISNA", inspect((value) => isError(value) && value.code === "#N/A")],
  ["ISNONTEXT", inspect((value) => !isText(value))],
  ["ISNUMBER", inspect((value) => typeof value === "number")],
  ["ISTEXT", inspect(isText)],
  ["NA", () => errorValue("#N/A")],
  ["NOT", combine((values) => !values[0]!)],
  ["OR", combine((values) => values.some(Boolean))],
  ["TRUE", () => true],
  ["XOR", combine((values) => values.filter(Boolean).length % 2 === 1)],
]);

export const LAZY_FUNCTIONS: ReadonlyMap<string, LazyFunction> = new Map<string, LazyFunction>([
  [
    "CHOOSE",
    (args) => {
      const first = args[0]!();
      if (isError(first)) return first;
      const index = toWhole(first);
      if (typeof index !== "number") return index;
      return index < 1 || index >= args.length ? errorValue("#VALUE!") : args[index]!();
    },
  ],
  [
    "IF",
    (args) => {
      const condition = toLogical(args[0]!());
      if (typeof condition !== "boolean") return condition;
      if (args.length === 1) return condition;
      if (condition) return args[1]!();
      return args.length > 2 ? args[2]!() : false;
    },
  ],
  [
    "IFERROR",
    (args) => {
      const value = args[0]!();
      return isError(value) ? args[1]!() : value;
    },
  ],
  [
    "IFNA",
    (args) => {
      const value = args[0]!();
      return isError(value) && value.code === "#N/A" ? args[1]!() : value;
    },
  ],
]);
