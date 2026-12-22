/**
 * Which rows and columns of the table are on screen (M3 PR 3): only those, and a few around them, are in the DOM, so
 * a 50,000-row database renders as fast as a 50-row one. Sizes are fixed, so where an item is follows from its index.
 */

/** Pixels: a row's height, the header's, the frozen title column's width and every other column's. */
export const ROW_HEIGHT = 34;
export const HEADER_HEIGHT = 36;
export const TITLE_WIDTH = 280;
/** The names' column on a phone (M1b PR 5): narrow enough to leave room for a column of cells beside it. */
export const PHONE_TITLE_WIDTH = 150;
export const COLUMN_WIDTH = 180;
/** Items drawn beyond each edge, so scrolling a little shows no gap. */
export const OVERSCAN = 6;
/** The viewport assumed until the table is measured (or where nothing is, as in tests). */
export const DEFAULT_VIEWPORT = { width: 1200, height: 640 };

/** The items `[start, end)` that show in `viewport` pixels scrolled by `offset`, with `overscan` either side. */
export function windowOf(offset: number, viewport: number, size: number, count: number, overscan = OVERSCAN): { start: number; end: number } {
  if (count <= 0 || size <= 0) return { start: 0, end: 0 };
  const top = Math.max(0, Number.isFinite(offset) ? offset : 0);
  const first = Math.min(count - 1, Math.floor(top / size));
  const last = Math.min(count, Math.ceil((top + Math.max(0, viewport)) / size));
  return { start: Math.max(0, first - overscan), end: Math.min(count, Math.max(last, first + 1) + overscan) };
}

/**
 * The scroll offset that shows item `index` whole in a viewport of `viewport` pixels now at `offset`, changing it as
 * little as possible. `before` is what covers the start of the viewport (a sticky header or column).
 */
export function scrollTo(index: number, offset: number, viewport: number, size: number, before = 0): number {
  const start = index * size;
  const end = start + size;
  const visible = Math.max(size, viewport - before);
  if (start < offset) return start;
  if (end > offset + visible) return end - visible;
  return offset;
}

/**
 * The rows in the order last drawn, with what they hold now: kept while a cell is open or a press is under way, or a
 * change just saved could sort another row under the pointer. A row deleted meanwhile goes; one that no longer matches
 * the view stays until the order is let go.
 */
export function inOrder<R extends { id: string }>(drawn: readonly R[], now: readonly R[]): R[] {
  const byId = new Map(now.map((r) => [r.id, r]));
  return drawn.flatMap((r) => byId.get(r.id) ?? []);
}

/** A cell in the table: `row` among the rows shown, `column` 0 for the title and 1.. for the properties. */
export type Cell = { row: number; column: number };

/** Where a key moves the active cell, kept inside `rows` × `columns`; undefined for a key that doesn't move it. */
export function moved(cell: Cell, key: string, rows: number, columns: number, page = 10): Cell | undefined {
  const clamp = (row: number, column: number): Cell => ({ row: Math.max(0, Math.min(rows - 1, row)), column: Math.max(0, Math.min(columns - 1, column)) });
  if (rows === 0 || columns === 0) return undefined;
  switch (key) {
    case "ArrowUp":
      return clamp(cell.row - 1, cell.column);
    case "ArrowDown":
      return clamp(cell.row + 1, cell.column);
    case "ArrowLeft":
      return clamp(cell.row, cell.column - 1);
    case "ArrowRight":
      return clamp(cell.row, cell.column + 1);
    case "PageUp":
      return clamp(cell.row - page, cell.column);
    case "PageDown":
      return clamp(cell.row + page, cell.column);
    case "Home":
      return clamp(cell.row, 0);
    case "End":
      return clamp(cell.row, columns - 1);
    default:
      return undefined;
  }
}
