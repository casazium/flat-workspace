import table from "./fuel-costs.v1.json" with { type: "json" };
import { CellFuelExhausted } from "./value.ts";

/** The fuel table is part of language version 1 (design sections 9a and 11). Changing a cost needs a new language version. */
export type FuelKind = keyof typeof table.costs;
export type FuelCosts = Readonly<Record<FuelKind, number>>;

export const FUEL_V1 = Object.freeze({
  languageVersion: table.languageVersion,
  cellFuel: table.cellFuel,
  passFuel: table.passFuel,
  costs: Object.freeze({ ...table.costs }) as FuelCosts,
});

export const FUEL_KINDS = Object.freeze(Object.keys(table.costs) as FuelKind[]);

/** Text is charged per started block of 16 code points, and at least one block. */
export function textBlocks(codePoints: number): number {
  if (!Number.isSafeInteger(codePoints) || codePoints < 0) throw new RangeError("codePoints must be a whole length");
  return Math.max(1, Math.ceil(codePoints / 16));
}

/** The fuel for processing text: `textBlocks` times the block cost. */
export function textFuel(codePoints: number, cost: number = FUEL_V1.costs.textPer16CodePoints): number {
  if (!Number.isSafeInteger(cost) || cost <= 0) throw new RangeError("cost must be a positive whole number");
  return textBlocks(codePoints) * cost;
}

/** What a function may charge to its cell. Each charge happens before the work it pays for. */
export type FuelSink = {
  charge(kind: FuelKind, units: number): void;
  chargeText(codePoints: number): void;
  chargeSearch(codePoints: number): void;
  /** Blocks of text that fails the NFC quick check, at a normalization point before its slow path (`nfc` counts them). */
  chargeComplex(blocks: number): void;
};

export type FuelMeter = FuelSink & {
  readonly total: number;
  /** Units charged so far, by kind: what calibration fits against and what the work-counter test checks. */
  readonly units: Readonly<Record<FuelKind, number>>;
};

function checkCosts(costs: FuelCosts): void {
  for (const kind of FUEL_KINDS) if (!Number.isSafeInteger(costs[kind]) || costs[kind] <= 0) throw new RangeError(`cost of ${kind} must be a positive whole number`);
}
checkCosts(FUEL_V1.costs);
const NO_UNITS = Object.freeze(Object.fromEntries(FUEL_KINDS.map((kind) => [kind, 0])) as Record<FuelKind, number>);

/** One cell's meter. Crossing the limit aborts the cell and reports the total including that charge. */
export function createFuelMeter(limit: number = FUEL_V1.cellFuel, costs: FuelCosts = FUEL_V1.costs): FuelMeter {
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new RangeError("limit must be a whole number or Infinity");
  // The version 1 table is checked once at load; a meter is made for every cell.
  if (costs !== FUEL_V1.costs) checkCosts(costs);
  let total = 0;
  const units: Record<FuelKind, number> = { ...NO_UNITS };
  const charge = (kind: FuelKind, count: number) => {
    const cost = Object.hasOwn(costs, kind) ? costs[kind] : undefined;
    if (cost === undefined) throw new RangeError(`unknown fuel kind ${String(kind)}`);
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("units must be a whole number");
    total += count * cost;
    // Units count only what was paid: the charge that crosses the limit aborts before its work, so it isn't counted.
    if (total > limit) throw new CellFuelExhausted(total);
    units[kind] += count;
  };
  return {
    charge,
    chargeText: (codePoints) => charge("textPer16CodePoints", textBlocks(codePoints)),
    chargeSearch: (codePoints) => charge("searchCodePoint", codePoints),
    chargeComplex: (blocks) => charge("complexTextPer16", blocks),
    get total() {
      return total;
    },
    units,
  };
}
