import { MAX_FORMULA_SOURCE_UNITS } from "@workspace/schema";

/** Limits from the design (section 6). Deterministic: exceeding one is a diagnostic, never a crash. */
export const LIMITS = {
  /** Checked before lexing. The largest valid display form is 147,712 units. */
  rawUnits: 150_000,
  /** Including whitespace and the intro, with each reference token counted as one unit. */
  sourceUnits: 16_384,
  /** One reference token, raw: a 256-unit name with every unit escaped, plus its brackets. */
  referenceUnits: 514,
  /** Excluding whitespace and the intro "=". */
  tokens: 4_096,
  references: 256,
  /** Each "(" and each call is one level, checked on entry. */
  nesting: 128,
  prefixRun: 8,
  percentRun: 8,
  arguments: 255,
  diagnostics: 32,
} as const;

/** The schema's limit on stored source. */
export const MAX_STORED_UNITS = MAX_FORMULA_SOURCE_UNITS;
