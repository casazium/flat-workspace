import table from "./fuel-costs.v1.json" with { type: "json" };
import { CellFuelExhausted } from "./value.ts";

/** The fuel table is part of language version 1 (design sections 9a and 11). Changing a cost needs a new language version. */
export type FuelOperation = keyof typeof table.costs;

export const FUEL_V1 = Object.freeze({
  languageVersion: table.languageVersion,
  cellFuel: table.cellFuel,
  passFuel: table.passFuel,
  costs: Object.freeze({ ...table.costs }),
});

/** The cost of processing text: one unit per started block of 16 code points, and at least one. */
export function textFuel(codePoints: number, cost: number = FUEL_V1.costs.textPer16CodePoints): number {
  if (!Number.isSafeInteger(codePoints) || codePoints < 0) throw new RangeError("codePoints must be a whole length");
  if (!Number.isSafeInteger(cost) || cost <= 0) throw new RangeError("cost must be a positive whole number");
  return Math.max(1, Math.ceil(codePoints / 16)) * cost;
}

/** What a function may charge to its cell. Each charge happens before the work it pays for. */
export type FuelSink = { chargeText(codePoints: number): void; chargeSearch(codePoints: number): void };

/** One cell's meter. Crossing the limit aborts the cell and reports the total including that charge. */
export function createFuelMeter(limit: number = FUEL_V1.cellFuel): FuelSink & { readonly total: number } {
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new RangeError("limit must be a whole number or Infinity");
  let total = 0;
  const charge = (units: number) => {
    if (!Number.isSafeInteger(units) || units < 0) throw new RangeError("units must be a whole number");
    total += units;
    if (total > limit) throw new CellFuelExhausted(total);
  };
  return {
    chargeText: (codePoints) => charge(textFuel(codePoints)),
    chargeSearch: (codePoints) => charge(codePoints * FUEL_V1.costs.searchCodePoint),
    get total() {
      return total;
    },
  };
}
