import table from "./fuel-costs.v1.json" with { type: "json" };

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
