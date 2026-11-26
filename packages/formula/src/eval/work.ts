/**
 * Work counters (design: evaluator plan, PR 8). Each is a plain integer bumped once per call with its size, so the
 * cost in production is negligible. Tests compare them with the fuel units charged, which catches work that grows
 * faster than its charge. Nothing reads them at run time.
 */
export const WORK = {
  /** Code points normalized, folded or converted to text. */
  textCodePoints: 0,
  /** List items built or walked. */
  listItems: 0,
  /** Relation edges read inside cells. */
  edges: 0,
  /** Decimal digits of BigInts built for exact arithmetic. */
  bigintDigits: 0,
  /** Multiplications inside `powerOfTen`. */
  powerMultiplies: 0,
  /** Zone lookups: offsets read and local times resolved. */
  zoneLookups: 0,
  /** Transitions examined inside `resolveLocal`. */
  zoneScan: 0,
  /** Comparisons made by sorts. */
  sortCompares: 0,
  /** The larger of UTF-16 units and decomposed code points of text that took NFC's slow path. */
  complexUnits: 0,
  /** Code points SEARCH's window passed over. */
  searchSteps: 0,
};

export type WorkCounter = keyof typeof WORK;

export function resetWork(): void {
  for (const key of Object.keys(WORK) as WorkCounter[]) WORK[key] = 0;
}
