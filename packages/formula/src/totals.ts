import { compareSortKeys } from "./eval/compare.ts";
import type { DateContext } from "./eval/convert.ts";
import { decimalOf, powerOfTen } from "./eval/number.ts";
import type { Value } from "./eval/value.ts";

/**
 * A whole column's figures (decision 0172). The evaluator's own `SUM` rounds past 15 digits as it goes, so its last
 * digits depend on the rows' order. These don't: numbers are added as the decimals they are written as, as Postgres
 * adds them for chat, so sorting a table can't change its total.
 */

/** A total as text, which can hold more digits than a number: a plain decimal without spare zeros. */
export type ExactTotal = { count: number; sum: string; average: string | null };

/** Digits an average is worked out to that count: more than anyone is shown, so rounding it later rounds it once. */
const AVERAGE_DIGITS = 20;

/** `value` × 10^`exponent`, written out. */
function written(value: bigint, exponent: number): string {
  if (value === 0n) return "0";
  const digits = (value < 0n ? -value : value).toString();
  const sign = value < 0n ? "-" : "";
  if (exponent >= 0) return sign + digits + "0".repeat(exponent);
  const all = digits.padStart(1 - exponent, "0");
  const fraction = all.slice(exponent).replace(/0+$/, "");
  return sign + all.slice(0, exponent) + (fraction === "" ? "" : `.${fraction}`);
}

/** The sum and average of finite numbers, exact in any order. Of none, the sum is 0 and there is no average. */
export function exactTotal(numbers: Iterable<number>): ExactTotal {
  let count = 0;
  /** Whole numbers, added as such while that is exact. */
  let whole = 0;
  /** The rest: `total` × 10^`exponent`, which is never above 0. */
  let total = 0n;
  let exponent = 0;
  const powers = new Map<number, bigint>();
  const power = (n: number): bigint => {
    let p = powers.get(n);
    if (p === undefined) powers.set(n, (p = powerOfTen(n)));
    return p;
  };
  for (const n of numbers) {
    count++;
    if (Number.isSafeInteger(n) && Number.isSafeInteger(whole + n)) {
      whole += n;
      continue;
    }
    const decimal = decimalOf(n);
    if (decimal.exponent < exponent) {
      total *= power(exponent - decimal.exponent);
      exponent = decimal.exponent;
    }
    const value = BigInt(decimal.digits) * power(decimal.exponent - exponent);
    total += n < 0 ? -value : value;
  }
  total += BigInt(whole) * power(-exponent);
  if (count === 0) return { count, sum: "0", average: null };
  const size = (total < 0n ? -total : total).toString().length;
  const more = Math.max(0, AVERAGE_DIGITS + String(count).length - size);
  return { count, sum: written(total, exponent), average: written((total * power(more)) / BigInt(count), exponent - more) };
}

/**
 * Where the lowest or highest of `values` is, by number or by date; what is neither is passed over. Null when there is
 * none, or when there are both, which don't compare. A day comes before its own first instant, as a sorted view has it.
 */
export function extremeAt(values: readonly Value[], which: "lowest" | "highest", context: DateContext): number | null {
  let best: number | null = null;
  let kind: "number" | "date" | null = null;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    const is = typeof value === "number" ? "number" : typeof value === "object" && (value.t === "date" || value.t === "datetime") ? "date" : null;
    if (is === null) continue;
    if (kind !== null && kind !== is) return null;
    kind = is;
    if (best === null) {
      best = i;
      continue;
    }
    const held = values[best]!;
    const order = typeof value === "number" ? value - (held as number) : compareSortKeys(value, held, context);
    if (which === "highest" ? order > 0 : order < 0) best = i;
  }
  return best;
}
