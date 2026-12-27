export { displayText, rewriteRefs, toDisplay, toStored, validateStored } from "./forms.ts";
export type { PropertyContext, PropertyEntry, ReferenceStatus, RewriteResult, Segment, SegmentDiagnostic, SegmentFix, SegmentPosition, StoredResult, ValidationResult } from "./forms.ts";
export { LIMITS, MAX_STORED_UNITS } from "./limits.ts";
export { parseFormula } from "./parser.ts";
export { print, references } from "./print.ts";
export { checkArity, FUNCTIONS, LANGUAGE_VERSION } from "./registry.ts";
export type { Category, FunctionInfo } from "./registry.ts";
export { BINARY_OPS, ERROR_CODES } from "./tree.ts";
export type { BinaryOp, Diagnostic, DiagnosticCode, Edit, ErrorCode, Fix, Node, ParseResult, RefNode, Span } from "./tree.ts";

// The evaluator (design section 9a) and what views need to show, sort, group and filter its results (section 7).
// Number rules, function tables, Unicode, fuel and work counters stay internal; `evaluate` applies the cost table.
export { cellKey, evaluate, formulaGraphStatus } from "./eval/evaluate.ts";
export type { CellKey, EvaluateInput, EvaluationResult, EvaluationState, GraphStatus, RowSource, SchemaSnapshot, StoredValue } from "./eval/evaluate.ts";
export { groupRows, sortRows } from "./eval/compare.ts";
export type { Group, SortRow } from "./eval/compare.ts";
export type { DateContext } from "./eval/convert.ts";
export { prepareFilter } from "./eval/filter.ts";
export type { FilterCell, FilterResult, PreparedFilter } from "./eval/filter.ts";
export { prepareStoredReader } from "./eval/stored.ts";
export type { Cell, ReasonCode, Value } from "./eval/value.ts";
export { cellValue, displayValue, filterCellOf } from "./eval/view.ts";
export { createZoneContext } from "./eval/zone.ts";
export type { ZoneContext, ZoneData } from "./eval/zone.ts";
export { exactTotal, extremeAt } from "./totals.ts";
export type { ExactTotal } from "./totals.ts";
