import { describe, expect, it } from "vitest";
import * as formula from "./index.ts";
import type {
  Cell,
  CellKey,
  DateContext,
  EvaluateInput,
  EvaluationResult,
  EvaluationState,
  FilterCell,
  FilterResult,
  GraphStatus,
  Group,
  PreparedFilter,
  ReasonCode,
  RowSource,
  SchemaSnapshot,
  SortRow,
  StoredValue,
  Value,
  ZoneContext,
  ZoneData,
} from "./index.ts";

/**
 * The package entry point's exact surface (evaluator plan, PR 10). Anything added or removed here is a public API
 * change, so this list is changed on purpose, never to make a build pass.
 */

const PARSER_AND_FORMS = ["BINARY_OPS", "ERROR_CODES", "FUNCTIONS", "LANGUAGE_VERSION", "LIMITS", "MAX_STORED_UNITS", "checkArity", "displayText", "parseFormula", "print", "references", "rewriteRefs", "toDisplay", "toStored", "validateStored"];
const EVALUATOR = ["exactTotal", "extremeAt", "cellKey", "cellValue", "createZoneContext", "displayValue", "evaluate", "filterCellOf", "formulaGraphStatus", "groupRows", "prepareFilter", "prepareStoredReader", "sortRows"];

/** Compile-time only: each exported type is importable and has the shape views rely on. */
type Exported = {
  cell: Cell;
  key: CellKey;
  date: DateContext;
  input: EvaluateInput;
  result: EvaluationResult;
  state: EvaluationState;
  filterCell: FilterCell;
  filterResult: FilterResult;
  graph: GraphStatus;
  group: Group;
  prepared: PreparedFilter;
  reason: ReasonCode;
  rows: RowSource;
  schema: SchemaSnapshot;
  sortRow: SortRow;
  stored: StoredValue;
  value: Value;
  zone: ZoneContext;
  zoneData: ZoneData;
};
// Exhaustive: adding or removing a reason code is a public change, and this stops compiling until it is listed.
const reasonCodes: Record<ReasonCode, true> = { cycle: true, depth: true, deleted: true, disabled: true, fuel: true, "list-limit": true };
const sampleKey: Exported["key"] = formula.cellKey("row", "p_x");

describe("positive", () => {
  it("exports exactly the parser, the stored forms and the evaluator's public functions", () => {
    expect(Object.keys(formula).sort()).toEqual([...PARSER_AND_FORMS, ...EVALUATOR].sort());
  });

  it("exports every evaluator function as a function", () => {
    for (const name of EVALUATOR) expect(typeof (formula as Record<string, unknown>)[name]).toBe("function");
  });

  it("builds a cell key the result map uses", () => {
    expect(sampleKey).toBe("row\u0000p_x");
    expect(Object.keys(reasonCodes)).toHaveLength(6);
  });
});

describe("negative", () => {
  it("keeps the cost table, internal entry points, fuel, Unicode and test helpers internal", () => {
    const internal = ["evaluateInternal", "FUEL_V1", "cellFuel", "createFuelMeter", "compareValues", "filterMatches", "REASON_CODES", "toText", "nfc", "foldKey", "WORK", "runCorpusFormula", "prepareMeteredReader", "chargeSize", "readStored"];
    for (const name of internal) expect(Object.keys(formula)).not.toContain(name);
  });

  it("refuses a cell fuel from callers, because results must match between clients", () => {
    expect(() => formula.evaluate({ budgets: { cellFuel: 1 } } as unknown as EvaluateInput)).toThrow(RangeError);
  });
});

describe("edge cases", () => {
  it("has no default export, so imports must name what they use", () => {
    expect(Object.hasOwn(formula, "default")).toBe(false);
  });

  it("exports the types as types only, with no runtime value of the same name", () => {
    for (const name of ["Cell", "CellKey", "Value", "StoredValue", "PreparedFilter", "FilterCell", "ZoneData", "ReasonCode"]) expect(Object.keys(formula)).not.toContain(name);
  });
});
