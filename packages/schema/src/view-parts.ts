import { MAX_COLUMN_TOTALS, MAX_COLUMN_WIDTHS, type View } from "./index.ts";

/**
 * What of a view a change touched (decision 0161). A write names these beside the whole view, and the server applies only
 * them, so someone who widens a column offline doesn't undo a filter someone else added meanwhile, as cells of one row
 * already work (decision 0046).
 */
export const VIEW_FIELDS = ["name", "type", "filters", "sorts", "groupByPropertyId", "hiddenPropertyIds"] as const satisfies ReadonlyArray<keyof View>;
type Field = (typeof VIEW_FIELDS)[number];
/**
 * What a view holds by column, and how a change names one: this and its property, or `title`. An app that doesn't know
 * of one leaves it out, so its absence is never taken for its having been cleared.
 */
export const VIEW_COLUMNS = { columnWidths: "width:", columnTotals: "total:" } as const satisfies Partial<Record<keyof View, string>>;
type Columns = keyof typeof VIEW_COLUMNS;
const COLUMNS = Object.keys(VIEW_COLUMNS) as Columns[];
const LIMITS: Record<Columns, number> = { columnWidths: MAX_COLUMN_WIDTHS, columnTotals: MAX_COLUMN_TOTALS };

const isField = (part: string): part is Field => (VIEW_FIELDS as readonly string[]).includes(part);
/** What a part that names a column is of, and which column. */
const columnPart = (part: string): [Columns, string] | null => {
  const field = COLUMNS.find((c) => part.startsWith(VIEW_COLUMNS[c]) && part.length > VIEW_COLUMNS[c].length);
  return field === undefined ? null : [field, part.slice(VIEW_COLUMNS[field].length)];
};
export const isViewPart = (part: string): boolean => isField(part) || columnPart(part) !== null;

/** A value as JSON with its keys in order, so two equal settings compare equal however they were built. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v)) ?? "";

/** The parts in which `after` differs from `before`. */
export function viewParts(before: View, after: View): string[] {
  const parts: string[] = VIEW_FIELDS.filter((f) => canonical(before[f]) !== canonical(after[f]));
  for (const field of COLUMNS) {
    const [was, is]: Array<Readonly<Record<string, unknown>>> = [before[field] ?? {}, after[field] ?? {}];
    const columns = new Set([...Object.keys(was!), ...Object.keys(is!)]);
    for (const c of columns) if (was![c] !== is![c]) parts.push(`${VIEW_COLUMNS[field]}${c}`);
  }
  return parts;
}

/** `base` with `parts` as `from` has them: one it doesn't have is taken away. */
export function withViewParts(base: View, from: Partial<View>, parts: readonly string[]): View {
  const next: Record<string, unknown> = { ...base };
  const byColumn = new Map<Columns, Map<string, unknown>>();
  for (const part of parts) {
    if (isField(part)) {
      if (from[part] === undefined) delete next[part];
      else next[part] = from[part];
      continue;
    }
    const named = columnPart(part);
    if (named === null) continue;
    const [field, column] = named;
    const held = byColumn.get(field) ?? new Map<string, unknown>(Object.entries(base[field] ?? {}));
    byColumn.set(field, held);
    const given: Readonly<Record<string, unknown>> | undefined = from[field];
    const value = given !== undefined && Object.hasOwn(given, column) ? given[column] : undefined;
    held.delete(column);
    if (value !== undefined) held.set(column, value);
  }
  for (const [field, held] of byColumn) setColumns(next, field, held);
  return next as View;
}

/** Sets what a view holds by column, or takes it away rather than leaving an empty list; the latest of more than fit. */
function setColumns(view: Record<string, unknown>, field: Columns, held: ReadonlyMap<string, unknown>): void {
  if (held.size === 0) delete view[field];
  else view[field] = Object.fromEntries([...held].slice(-LIMITS[field]));
}

/**
 * A view with the columns of its widths and totals renamed by `to`, leaving out those it has no name for: a view that is
 * exported or imported names only properties that go with it.
 */
export function mapColumns<V extends View>(view: V, to: (column: string) => string | undefined): V {
  const fields = COLUMNS.filter((f) => view[f] !== undefined);
  if (fields.length === 0) return view;
  const next: Record<string, unknown> = { ...view };
  for (const field of fields) {
    setColumns(next, field, new Map(Object.entries(view[field]!).flatMap(([c, held]) => (to(c) === undefined ? [] : [[to(c)!, held] as const]))));
  }
  return next as V;
}

/** `view` with what it doesn't have by column, as `held` has it: an app that doesn't know of them sends them no more. */
export function keepColumns(view: View, held: View): View {
  const kept = COLUMNS.filter((f) => view[f] === undefined && held[f] !== undefined);
  return kept.length === 0 ? view : { ...view, ...Object.fromEntries(kept.map((f) => [f, held[f]])) };
}

/** How many columns a view names in its widths and totals. */
export const namedColumns = (view: Partial<View>): string[] => COLUMNS.flatMap((f) => Object.keys(view[f] ?? {}));
