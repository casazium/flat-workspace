import { createZoneContext, filterCellOf, groupRows, prepareFilter, prepareStoredReader, type FilterCell, type PreparedFilter, type StoredValue, type Value, type ZoneContext } from "@workspace/formula";
import { TITLE_REF, type Property, type PropertyType, type View } from "@workspace/schema";
import { keyBetween } from "@workspace/schema/order";
import type { DatabaseData, DatabaseRow } from "../rows/databases.ts";
import type { Person } from "./cells.ts";
import { isState, type Computed } from "./computed.ts";

/**
 * What a view shows (M3 PR 4; docs/design/m3-databases.md, "Filters and sorts"): its rows filtered and sorted on the
 * device, over the local copy, so a view opens offline. Filters, sorts and groups use `packages/formula`'s readers and
 * comparisons (formula semantics, section 7), so a view orders values exactly as formulas see them.
 */

export type Filter = View["filters"][number];
export type FilterOperator = Filter["operator"];
export type Sort = View["sorts"][number];

/**
 * Workspaces have no time zone yet, so views read dates in UTC. Cells written here hold days, not instants, which no
 * zone changes; a zone matters once formulas make date-times (PR 5).
 */
export const UTC: ZoneContext = createZoneContext({ name: "UTC", tzdataVersion: "none", initialOffsetSec: 0, transitions: [] }, Date.UTC(2026, 0, 1));

/** The row's name, as a text property a view can filter and sort on. */
export const TITLE_PROPERTY: Property = { id: TITLE_REF, name: "Name", type: "text", version: 0, deletedAt: null };

const op = (operator: FilterOperator, label: string) => ({ operator, label });
const EMPTY_OPS = [op("isEmpty", "is empty"), op("isNotEmpty", "is not empty")];
/**
 * The operators each type offers, with how a person reads them. A formula or rollup offers every comparison: its value
 * is compared by the type each row's result has (formula semantics, section 7), so one that doesn't fit a row's result
 * matches nothing there.
 */
export const OPERATORS: Readonly<Record<PropertyType, ReadonlyArray<{ operator: FilterOperator; label: string }>>> = {
  text: [op("contains", "contains"), op("equals", "is"), op("notEquals", "is not"), ...EMPTY_OPS],
  url: [op("contains", "contains"), op("equals", "is"), op("notEquals", "is not"), ...EMPTY_OPS],
  number: [op("equals", "="), op("notEquals", "≠"), op("greaterThan", ">"), op("lessThan", "<"), ...EMPTY_OPS],
  checkbox: [op("equals", "is")],
  date: [op("equals", "is"), op("before", "is before"), op("after", "is after"), ...EMPTY_OPS],
  select: [op("equals", "is"), op("notEquals", "is not"), ...EMPTY_OPS],
  multiSelect: [op("contains", "has"), op("notEquals", "doesn't have"), ...EMPTY_OPS],
  person: [op("contains", "has"), op("notEquals", "doesn't have"), ...EMPTY_OPS],
  relation: [op("contains", "has"), op("notEquals", "doesn't have"), ...EMPTY_OPS],
  formula: [op("contains", "contains"), op("equals", "is"), op("notEquals", "is not"), op("greaterThan", ">"), op("lessThan", "<"), op("before", "is before"), op("after", "is after"), ...EMPTY_OPS],
  rollup: [op("contains", "contains"), op("equals", "is"), op("notEquals", "is not"), op("greaterThan", ">"), op("lessThan", "<"), op("before", "is before"), op("after", "is after"), ...EMPTY_OPS],
};

/** Relations, formulas and rollups: their cells come from links and the evaluator, not from what a row stores. */
export const isComputed = (property: Property): property is Extract<Property, { type: "relation" | "formula" | "rollup" }> =>
  property.type === "relation" || property.type === "formula" || property.type === "rollup";
export const needsValue = (operator: FilterOperator) => operator !== "isEmpty" && operator !== "isNotEmpty";

/** What a filter or sort names: the row's name, or a live property it can use; undefined if it is gone or not usable yet. */
export function viewProperty(data: Pick<DatabaseData, "properties">, ref: string): Property | undefined {
  if (ref === TITLE_REF) return TITLE_PROPERTY;
  const found = data.properties.find((p) => p.property.id === ref)?.property;
  return found !== undefined && found.deletedAt === null ? found : undefined;
}

/** The properties a person can filter and sort on, the row's name first. */
export const viewProperties = (data: Pick<DatabaseData, "properties">): Property[] => [
  TITLE_PROPERTY,
  ...data.properties.map((p) => p.property).filter((p) => p.deletedAt === null),
];

/** A new filter on `property`, with its first operator and no value yet: it applies once it has one. */
export function newFilter(property: Property): Filter {
  return { propertyId: property.id, operator: OPERATORS[property.type][0]!.operator };
}

/**
 * Why a filter isn't applied: its property is gone, its operator doesn't fit, it has no value yet, or (for a formula or
 * rollup) some of its results aren't ready, and a view never filters on part of a column (formula semantics, section 10).
 */
export type FilterNote = { index: number; reason: "gone" | "operator" | "incomplete" | "undecodable" | "calculating" };
export type ViewResult = { rows: DatabaseRow[]; notes: FilterNote[] };

/** The stored value of `row` for `property` as the formula readers take it, with a person's id read as `person`. */
function stored(row: DatabaseRow, property: Property): StoredValue {
  if (property.id === TITLE_REF) return row.title;
  const raw = row.cells[property.id];
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
  return Array.isArray(raw) ? (raw as string[]) : String(JSON.stringify(raw));
}

/** What a filter sees of a row: person cells hold one id, which the filter reads as a list of one; a relation, its links. */
function filterCell(row: DatabaseRow, property: Property, computed: Computed | null): FilterCell {
  if (property.type === "relation") return filterCellOf(property, computed?.links(row.id, property.id).map((l) => l.id) ?? []);
  if (property.type === "formula" || property.type === "rollup") {
    const v = computed?.value(row.id, property);
    return { kind: "value", value: v === undefined || isState(v) ? { t: "empty", date: false } : v };
  }
  const raw = stored(row, property);
  if (property.type === "person") return filterCellOf(property, typeof raw === "string" ? [raw] : raw);
  return filterCellOf(property, raw);
}

/** A reader of a row's sort value: people sort by their names, as formulas read them; a computed cell in a state, last. */
function sortValue(property: Property, people: readonly Person[], computed: Computed | null): (row: DatabaseRow) => Value {
  if (isComputed(property)) {
    return (row) => {
      const v = computed?.value(row.id, property);
      return v === undefined || isState(v) ? { t: "empty", date: false } : v;
    };
  }
  const read = prepareStoredReader(property as Exclude<Property, { type: "relation" | "formula" | "rollup" }>);
  if (property.type !== "person") return (row) => read(stored(row, property));
  const names = new Map(people.map((p) => [p.id, p.name]));
  return (row) => {
    const raw = stored(row, property);
    return read(typeof raw === "string" ? [names.get(raw) ?? ""] : raw);
  };
}

/**
 * The view's rows: those matching every filter that applies, in the order of its sorts, then the database's manual
 * order. A filter that can't apply is left out and noted, rather than hiding every row.
 */
export function applyView(
  data: Pick<DatabaseData, "properties" | "rows">,
  view: Pick<View, "filters" | "sorts">,
  people: readonly Person[],
  context: ZoneContext = UTC,
  computed: Computed | null = null,
): ViewResult {
  const notes: FilterNote[] = [];
  const filters: Array<{ index: number; property: Property; matches: PreparedFilter }> = [];
  view.filters.forEach((filter, index) => {
    const property = viewProperty(data, filter.propertyId);
    if (property === undefined) return notes.push({ index, reason: "gone" });
    if (!OPERATORS[property.type].some((o) => o.operator === filter.operator)) return notes.push({ index, reason: "operator" });
    if (needsValue(filter.operator) && (filter.value === undefined || filter.value === null || filter.value === "")) return notes.push({ index, reason: "incomplete" });
    if (isComputed(property) && computed === null) return notes.push({ index, reason: "gone" });
    // A formula or rollup filters only when every row's result is ready: never on part of a column.
    if ((property.type === "formula" || property.type === "rollup") && data.rows.some((row) => isState(computed!.value(row.id, property)))) {
      return notes.push({ index, reason: "calculating" });
    }
    filters.push({ index, property, matches: prepareFilter(filter, property, context) });
  });
  const undecodable = new Set<number>();
  const rows = data.rows.filter((row) =>
    filters.every((f) => {
      const result = f.matches(filterCell(row, f.property, computed));
      if (result.warning === "undecodable") undecodable.add(f.index);
      return result.match;
    }),
  );
  for (const index of [...undecodable].sort((a, b) => a - b)) notes.push({ index, reason: "undecodable" });
  notes.sort((a, b) => a.index - b.index);

  // Each sort ranks the rows by its groups (equal values share a rank, blanks last); rows compare rank by rank.
  const ranks: Array<Map<string, number>> = [];
  for (const sort of view.sorts) {
    const property = viewProperty(data, sort.propertyId);
    if (property === undefined) continue;
    const value = sortValue(property, people, computed);
    const groups = groupRows(rows.map((row) => ({ rowId: row.id, value: value(row) })), sort.direction === "desc", context);
    const rank = new Map<string, number>();
    groups.forEach((g, i) => g.rowIds.forEach((id) => rank.set(id, i)));
    ranks.push(rank);
  }
  if (ranks.length === 0) return { rows, notes };
  const sorted = [...rows].sort((a, b) => {
    for (const rank of ranks) {
      const d = rank.get(a.id)! - rank.get(b.id)!;
      if (d !== 0) return d;
    }
    return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { rows: sorted, notes };
}

export type BoardColumn = { optionId: string | null; name: string; rows: DatabaseRow[] };

/**
 * A board's columns: "No value" first, then one per option of the select, in its order. A row whose value is no
 * longer an option is under "No value", as filters read it.
 */
export function boardColumns(property: Property, rows: readonly DatabaseRow[]): BoardColumn[] {
  const options = "options" in property ? property.options : [];
  const columns: BoardColumn[] = [{ optionId: null, name: "No value", rows: [] }, ...options.map((o) => ({ optionId: o.id, name: o.name, rows: [] as DatabaseRow[] }))];
  const byId = new Map(columns.map((c) => [c.optionId, c]));
  for (const row of rows) {
    const value = row.cells[property.id];
    (byId.get(typeof value === "string" ? value : null) ?? columns[0]!).rows.push(row);
  }
  return columns;
}

export type Placement = { id: string; sortKey: string };

/**
 * The writes that put row `rowId` at `index` in `order` (rows as shown, in manual order), without moving anyone else
 * there: usually the row's own new key, between its new neighbours'. Neighbours sharing a key (two rows added offline
 * at once) get new keys after it too, so the order holds. Empty when the row is already there.
 */
export function placement(order: readonly Placement[], rowId: string, index: number): Placement[] {
  const from = order.findIndex((r) => r.id === rowId);
  const rest = order.filter((r) => r.id !== rowId);
  const at = Math.max(0, Math.min(index, rest.length));
  if (from === at) return [];
  const low = at === 0 ? null : rest[at - 1]!.sortKey;
  const after = rest.slice(at);
  // Rows just after the gap that share `low` (keys tie, and ids order them) move up behind the row, up to the first
  // key above it.
  const tied = low === null ? 0 : after.findIndex((r) => r.sortKey > low);
  const run = tied === -1 ? after : after.slice(0, tied);
  const high = tied === -1 ? null : (after[tied]?.sortKey ?? null);
  const writes: Placement[] = [];
  let key = keyBetween(low, high);
  writes.push({ id: rowId, sortKey: key });
  for (const r of run) {
    key = keyBetween(key, high);
    writes.push({ id: r.id, sortKey: key });
  }
  return writes;
}
