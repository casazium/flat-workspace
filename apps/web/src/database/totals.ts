import { cellValue, exactTotal, extremeAt, displayValue, prepareStoredReader, type StoredValue, type Value } from "@workspace/formula";
import { TITLE_REF, type Property } from "@workspace/schema";
import { cellProblem, isWritable } from "@workspace/schema/cells";
import type { DatabaseRow } from "../rows/databases.ts";
import { cellText, numbers } from "./cells.ts";
import { STATE_TEXT, type Computed } from "./computed.ts";
import { UTC } from "./views.ts";

/**
 * What stands under a table's columns (decision 0172; docs/design/column-totals.md): which figures a column can have,
 * and working one out on the device from the rows shown. A view holds only the choice.
 */
export const TOTALS = {
  sum: "Sum",
  average: "Average",
  lowest: "Lowest",
  highest: "Highest",
  earliest: "Earliest",
  latest: "Latest",
  checked: "Checked",
  unchecked: "Not checked",
  filled: "Filled in",
  empty: "Empty",
  rows: "Number of rows",
} as const;
export type TotalKind = keyof typeof TOTALS;

/** Totals by property, `title` for the names' column, as a view holds them: some may be of kinds this app doesn't know. */
export type Totals = Readonly<Record<string, string>>;
/** Sets a column's total; null takes it away. */
export type OnTotal = (column: string, kind: TotalKind | null) => void;

const NUMBERS = ["sum", "average", "lowest", "highest"] as const;
const FILLED = ["filled", "empty"] as const;
/** The totals a column can have, in the order a menu lists them. */
export function totalsFor(column: Property | typeof TITLE_REF): readonly TotalKind[] {
  if (column === TITLE_REF) return ["rows"];
  switch (column.type) {
    case "number":
    case "formula":
    case "rollup":
      return [...NUMBERS, ...FILLED];
    case "date":
      return ["earliest", "latest", ...FILLED];
    // A box not ticked and one never touched look the same.
    case "checkbox":
      return ["checked", "unchecked"];
    default:
      return FILLED;
  }
}

/** The total a view holds for a column, if this app knows it and it fits what the column is now. */
export function totalOf(totals: Totals, column: Property | typeof TITLE_REF): TotalKind | null {
  const id = column === TITLE_REF ? column : column.id;
  const kind = Object.hasOwn(totals, id) ? totals[id] : undefined;
  return totalsFor(column).find((k) => k === kind) ?? null;
}

/**
 * Whether a column's values are numbers, which line up on the right (decision 0173). A formula's or rollup's kind is
 * known only from its results: from the first that has a value, in the order of the rows.
 */
export function givesNumbers(property: Property, rows: readonly DatabaseRow[], computed: Computed | null): boolean {
  if (property.type === "number") return true;
  if (computed === null || (property.type !== "formula" && property.type !== "rollup")) return false;
  for (const row of rows) {
    const cell = computed.cell(row.id, property.id);
    if (cell === undefined || cell.kind !== "value") continue;
    const empty = cell.value === "" || (typeof cell.value === "object" && cell.value.t === "empty");
    if (!empty) return typeof cell.value === "number";
  }
  return false;
}

/** Shown where there is nothing to give: the average of no numbers, say. */
export const NO_FIGURE = "–";
const count = (n: number) => numbers.cell(n);
const rowsText = (n: number) => `${count(n)} ${n === 1 ? "row" : "rows"}`;
/** The names' place in the line: how many rows there are, or how many of them a filter leaves. */
export const rowCount = (shown: number, all: number, filtered: boolean): string => (filtered ? `${count(shown)} of ${rowsText(all)}` : rowsText(shown));

/** A column's figure over `rows`, as text. `kind` is one `totalsFor` gives for it. */
export function figureOf(kind: TotalKind, property: Property, rows: readonly DatabaseRow[], computed: Computed | null): string {
  if (property.type === "relation") {
    if (computed === null) return NO_FIGURE;
    const filled = rows.filter((row) => computed.links(row.id, property.id).length > 0).length;
    return count(kind === "filled" ? filled : rows.length - filled);
  }
  return isWritable(property) ? storedFigure(kind, property, rows) : computedFigure(kind, property, rows, computed);
}

const NOBODY: ReadonlySet<string> = new Set();
/** Over cells a person writes. A value that doesn't fit the column's type, waiting to be converted, counts as empty. */
function storedFigure(kind: TotalKind, property: Extract<Property, { type: "number" | "date" | "checkbox" | "text" | "url" | "person" | "select" | "multiSelect" }>, rows: readonly DatabaseRow[]): string {
  if (kind === "checked" || kind === "unchecked") {
    const checked = rows.filter((row) => row.cells[property.id] === true).length;
    return count(kind === "checked" ? checked : rows.length - checked);
  }
  // Someone who has left, or whom this device may not know of, is still filled in, as the view's filters and chat have it.
  const fits = (v: unknown) => (property.type === "person" ? typeof v === "string" : cellProblem(property, v, NOBODY) === null);
  const values = rows.map((row) => row.cells[property.id]).filter((v) => v !== undefined && v !== null && v !== "" && fits(v));
  if (kind === "filled") return count(values.length);
  if (kind === "empty") return count(rows.length - values.length);
  if (property.type === "number") return numberFigure(kind, values as number[], property.format);
  // A date that isn't a real day, such as 31 February, reads as an error, which `extremeAt` passes over, as chat does.
  const read = prepareStoredReader(property);
  const at = extremeAt(values.map((v) => read(v as StoredValue)), kind === "latest" ? "highest" : "lowest", UTC);
  return at === null ? NO_FIGURE : cellText(property, values[at], []);
}

function numberFigure(kind: TotalKind, values: readonly number[], format: Extract<Property, { type: "number" }>["format"] = "plain"): string {
  if (kind === "sum") return numbers.cell(exactTotal(values).sum, format);
  if (kind === "average") {
    const { average } = exactTotal(values);
    return average === null ? NO_FIGURE : numbers.average(average, format);
  }
  const at = extremeAt(values, kind === "highest" ? "highest" : "lowest", UTC);
  return at === null ? NO_FIGURE : numbers.cell(values[at]!, format);
}

/** The states a computed cell can be in, the strongest first (formula semantics, section 10). */
const STATES = ["notAvailable", "updateRequired", "calculating"] as const;

/**
 * Over a formula's or rollup's results. A cell without one is never passed over in silence: the figure is replaced by
 * the words such a cell shows, or by how many are in error. A list, a yes or no and text aren't added up.
 */
function computedFigure(kind: TotalKind, property: Property, rows: readonly DatabaseRow[], computed: Computed | null): string {
  if (computed === null) return NO_FIGURE;
  const states = new Set<string>();
  const values: Value[] = [];
  let errors = 0;
  for (const row of rows) {
    const cell = computed.cell(row.id, property.id);
    // Nothing could be worked out: a sum of 0 would say otherwise.
    if (cell === undefined) return NO_FIGURE;
    const read = cellValue(cell);
    if (read.kind !== "value") states.add(read.kind);
    else {
      if (typeof read.value === "object" && read.value.t === "error") errors++;
      values.push(read.value);
    }
  }
  const state = STATES.find((s) => states.has(s));
  if (state !== undefined) return STATE_TEXT[state];
  if (kind === "filled" || kind === "empty") {
    const empty = values.filter((v) => v === "" || (typeof v === "object" && v.t === "empty")).length;
    return count(kind === "empty" ? empty : values.length - empty);
  }
  if (errors > 0) return `${count(errors)} ${errors === 1 ? "error" : "errors"}`;
  if (kind === "sum" || kind === "average") return numberFigure(kind, values.filter((v) => typeof v === "number"));
  const at = extremeAt(values, kind === "highest" ? "highest" : "lowest", UTC);
  if (at === null) return NO_FIGURE;
  const best = values[at]!;
  return typeof best === "number" ? numbers.cell(best) : displayValue(best, UTC);
}
