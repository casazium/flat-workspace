import { MAX_COLUMN_WIDTHS, type View } from "./index.ts";

/**
 * What of a view a change touched (decision 0161). A write names these beside the whole view, and the server applies only
 * them, so someone who widens a column offline doesn't undo a filter someone else added meanwhile, as cells of one row
 * already work (decision 0046).
 */
export const VIEW_FIELDS = ["name", "type", "filters", "sorts", "groupByPropertyId", "hiddenPropertyIds"] as const satisfies ReadonlyArray<keyof View>;
type Field = (typeof VIEW_FIELDS)[number];
/** One column's width: `width:` and its property, or `title`. */
export const WIDTH_PART = "width:";

const isField = (part: string): part is Field => (VIEW_FIELDS as readonly string[]).includes(part);
export const isViewPart = (part: string): boolean => isField(part) || (part.startsWith(WIDTH_PART) && part.length > WIDTH_PART.length);

/** A value as JSON with its keys in order, so two equal settings compare equal however they were built. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v)) ?? "";

/** The parts in which `after` differs from `before`. */
export function viewParts(before: View, after: View): string[] {
  const [was, is] = [before.columnWidths ?? {}, after.columnWidths ?? {}];
  const columns = [...new Set([...Object.keys(was), ...Object.keys(is)])];
  return [...VIEW_FIELDS.filter((f) => canonical(before[f]) !== canonical(after[f])), ...columns.filter((c) => was[c] !== is[c]).map((c) => `${WIDTH_PART}${c}`)];
}

/** `base` with `parts` as `from` has them: one it doesn't have is taken away. */
export function withViewParts(base: View, from: Partial<View>, parts: readonly string[]): View {
  const next: Record<string, unknown> = { ...base };
  const widths = new Map(Object.entries(base.columnWidths ?? {}));
  for (const part of parts) {
    if (isField(part)) {
      if (from[part] === undefined) delete next[part];
      else next[part] = from[part];
    } else if (part.startsWith(WIDTH_PART)) {
      const column = part.slice(WIDTH_PART.length);
      const width = from.columnWidths !== undefined && Object.hasOwn(from.columnWidths, column) ? from.columnWidths[column] : undefined;
      widths.delete(column);
      if (width !== undefined) widths.set(column, width);
    }
  }
  return withWidths(next as View, widths);
}

/** A view with these widths, or none at all rather than an empty list; the latest of more than a view can hold. */
function withWidths({ columnWidths: _, ...view }: View, widths: ReadonlyMap<string, number>): View {
  return widths.size === 0 ? view : { ...view, columnWidths: Object.fromEntries([...widths].slice(-MAX_COLUMN_WIDTHS)) };
}

/**
 * A view with its widths' columns renamed by `to`, leaving out those it has no name for: a view that is copied, exported
 * or imported names only properties that go with it.
 */
export function mapWidths<V extends View>(view: V, to: (column: string) => string | undefined): V {
  if (view.columnWidths === undefined) return view;
  return withWidths(view, new Map(Object.entries(view.columnWidths).flatMap(([c, w]) => (to(c) === undefined ? [] : [[to(c)!, w] as const])))) as V;
}
