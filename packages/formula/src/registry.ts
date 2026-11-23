import { LIMITS } from "./limits.ts";
import { calls } from "./print.ts";
import type { Diagnostic, Node } from "./tree.ts";

/** The function set and arities (design section 7). What each function computes is in the semantics design. */

export const LANGUAGE_VERSION = 1;

export type FunctionInfo = { name: string; category: Category; min: number; max: number; since: number };
export type Category = "math" | "aggregate" | "text" | "logic" | "information" | "date" | "ours";

const n = LIMITS.arguments;

const TABLE: readonly [Category, string, number, number][] = [
  ["math", "ABS", 1, 1], ["math", "CEILING", 1, 3], ["math", "EXP", 1, 1], ["math", "FLOOR", 1, 3], ["math", "INT", 1, 1],
  ["math", "LN", 1, 1], ["math", "LOG", 1, 2], ["math", "LOG10", 1, 1], ["math", "MOD", 2, 2], ["math", "PI", 0, 0],
  ["math", "POWER", 2, 2], ["math", "ROUND", 1, 2], ["math", "ROUNDDOWN", 1, 2], ["math", "ROUNDUP", 1, 2],
  ["math", "SIGN", 1, 1], ["math", "SQRT", 1, 1], ["math", "TRUNC", 1, 2],

  ["aggregate", "AVERAGE", 1, n], ["aggregate", "COUNT", 1, n], ["aggregate", "COUNTA", 1, n], ["aggregate", "COUNTBLANK", 1, n],
  ["aggregate", "MAX", 1, n], ["aggregate", "MEDIAN", 1, n], ["aggregate", "MIN", 1, n], ["aggregate", "PRODUCT", 1, n], ["aggregate", "SUM", 1, n],

  ["text", "CONCATENATE", 1, n], ["text", "EXACT", 2, 2], ["text", "FIND", 2, 3], ["text", "LEFT", 1, 2], ["text", "LEN", 1, 1],
  ["text", "LOWER", 1, 1], ["text", "MID", 3, 3], ["text", "PROPER", 1, 1], ["text", "REPLACE", 4, 4], ["text", "REPT", 2, 2],
  ["text", "RIGHT", 1, 2], ["text", "SEARCH", 2, 3], ["text", "SUBSTITUTE", 3, 4], ["text", "T", 1, 1], ["text", "TRIM", 1, 1],
  ["text", "UPPER", 1, 1], ["text", "VALUE", 1, 1],

  ["logic", "AND", 1, n], ["logic", "CHOOSE", 2, n], ["logic", "FALSE", 0, 0], ["logic", "IF", 1, 3], ["logic", "IFERROR", 2, 2],
  ["logic", "IFNA", 2, 2], ["logic", "NOT", 1, 1], ["logic", "OR", 1, n], ["logic", "TRUE", 0, 0], ["logic", "XOR", 1, n],

  ["information", "ISBLANK", 1, 1], ["information", "ISERR", 1, 1], ["information", "ISERROR", 1, 1], ["information", "ISLOGICAL", 1, 1],
  ["information", "ISNA", 1, 1], ["information", "ISNONTEXT", 1, 1], ["information", "ISNUMBER", 1, 1], ["information", "ISTEXT", 1, 1],
  ["information", "NA", 0, 0],

  ["date", "DATE", 3, 3], ["date", "DATEVALUE", 1, 1], ["date", "DAY", 1, 1], ["date", "DAYS", 2, 2], ["date", "EDATE", 2, 2],
  ["date", "EOMONTH", 2, 2], ["date", "HOUR", 1, 1], ["date", "ISOWEEKNUM", 1, 1], ["date", "MINUTE", 1, 1], ["date", "MONTH", 1, 1],
  ["date", "NOW", 0, 0], ["date", "SECOND", 1, 1], ["date", "TODAY", 0, 0], ["date", "WEEKDAY", 1, 2], ["date", "YEAR", 1, 1],

  ["ours", "DB.DATEONLY", 1, 1], ["ours", "DB.DATETIME", 3, 6], ["ours", "DB.HAS", 2, 2],
];

/** A Map, so `constructor` and `__proto__` are ordinary unknown names. */
export const FUNCTIONS: ReadonlyMap<string, FunctionInfo> = new Map(
  TABLE.map(([category, name, min, max]) => [name, { name, category, min, max, since: 1 }]),
);

/** Unknown functions, functions newer than the version, and wrong argument counts, in source order. */
export function checkArity(tree: Node | null, languageVersion: number = LANGUAGE_VERSION): Diagnostic[] {
  const errors: Diagnostic[] = [];
  for (const call of calls(tree)) {
    if (errors.length >= LIMITS.diagnostics) break;
    const info = FUNCTIONS.get(call.name);
    if (!info || info.since > languageVersion) {
      errors.push({ code: "unknown-function", span: call.span, params: { name: call.name } });
    } else if (call.args.length < info.min || call.args.length > info.max) {
      errors.push({ code: "arity", span: call.span, params: { name: call.name, min: info.min, max: info.max, got: call.args.length } });
    }
  }
  return errors;
}
