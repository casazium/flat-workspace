import type { Property } from "@workspace/schema";
import { toText, type DateContext } from "./convert.ts";
import type { FilterCell } from "./filter.ts";
import { prepareStoredReader, type StoredValue } from "./stored.ts";
import { errorValue, type Cell, type Value } from "./value.ts";

/**
 * What views need from the evaluator's results and stored rows (design sections 7 and 9a), so a view shows, sorts,
 * groups and filters exactly the values formulas see.
 */

/**
 * A cell as a value, or the state that stands in for one. An Error cell is an Error value, as a formula reading it gets;
 * `calculating`, `updateRequired` and `notAvailable` have no value. A view shows such a cell as its state, and a view
 * that filters, sorts or groups on a column holding one shows the strongest such state (`notAvailable`, then
 * `updateRequired`, then `calculating`) as a whole, never a partial set of rows (design sections 10 to 12).
 */
export function cellValue(cell: Cell): { kind: "value"; value: Value } | { kind: "calculating" | "updateRequired" | "notAvailable" } {
  switch (cell.kind) {
    case "value":
      return { kind: "value", value: cell.value };
    case "error":
      return { kind: "value", value: errorValue(cell.error, cell.reason) };
    default:
      return { kind: cell.kind };
  }
}

/**
 * A value as display text, also used for group labels: what `&` would make of it, with an Error shown as its code and
 * Empty as "". DateTimes are shown in the given zone.
 */
export function displayValue(value: Value, zone: DateContext): string {
  const text = toText(value, zone);
  return typeof text === "string" ? text : text.code;
}

type CellOf = (raw: StoredValue) => FilterCell;
const prepared = new WeakMap<Property, CellOf>();

const isStrings = (raw: StoredValue): raw is readonly string[] => Array.isArray(raw) && raw.every((item) => typeof item === "string");
const NOT_READABLE: FilterCell = Object.freeze({ kind: "value", value: errorValue("#VALUE!") });

function prepareCellOf(property: Property): CellOf {
  switch (property.type) {
    case "formula":
    case "rollup":
      throw new RangeError(`a ${property.type} property has no stored value: filter on cellValue of its cell`);
    case "select": {
      const live = new Set(property.options.map((option) => option.id));
      return (raw) => {
        const id = typeof raw === "string" ? raw : null;
        return { kind: "option", id, live: id !== null && live.has(id) };
      };
    }
    case "multiSelect": {
      const live = new Set(property.options.map((option) => option.id));
      // As the formula reader does, an array keeps only entries that are current option ids; anything else is #VALUE!.
      return (raw) => {
        if (raw === null) return { kind: "items", ids: [] };
        return Array.isArray(raw) ? { kind: "items", ids: raw.filter((id): id is string => typeof id === "string" && live.has(id)) } : NOT_READABLE;
      };
    }
    case "person":
    case "relation":
      // Item ids: person ids (not the display names formulas read), or a relation's readable edge targets.
      return (raw) => {
        if (raw === null) return { kind: "items", ids: [] };
        return isStrings(raw) ? { kind: "items", ids: [...raw] } : NOT_READABLE;
      };
    default: {
      const read = prepareStoredReader(property);
      return (raw) => ({ kind: "value", value: read(raw) });
    }
  }
}

/**
 * The cell a filter sees for one row (design section 7). `raw` is:
 *
 * - for text, url, number, checkbox and date, the stored value, read exactly as formulas read it;
 * - for select, the stored option id; the cell says whether it is still an option;
 * - for multi-select, the stored option ids; stale ids are dropped;
 * - for person, the row's **person ids**. Filters compare ids, while `RowSource.getValue` gives formulas display names,
 *   so a view passes the ids it holds, not the stored names;
 * - for relation, the row's readable edge targets, as `RowSource.getEdges` gives them.
 *
 * The per-property work, such as the set of live option ids, is done on the first call for each property object and
 * reused. Property objects are snapshots: a schema change yields a new object, which is prepared afresh, and changing
 * one in place isn't seen. Throws `RangeError` for a formula or rollup property; for those, a view filters on
 * `{ kind: "value", value }` from `cellValue`, after checking that no cell it filters on is in a state.
 */
export function filterCellOf(property: Property, raw: StoredValue): FilterCell {
  let cellOf = prepared.get(property);
  if (cellOf === undefined) {
    cellOf = prepareCellOf(property);
    prepared.set(property, cellOf);
  }
  return cellOf(raw);
}
