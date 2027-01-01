import * as Y from "yjs";

/**
 * Evens out a table two people changed at the same moment (decision 0205). One adds a row while the other adds a column:
 * each change is right by itself, and together they leave the new row a cell short. Only the page service does this, and
 * in the same step as the change that made it so: one place mends each page, and nobody is sent the table uneven.
 *
 * Nothing written is ever taken out: a row that is too wide loses empty cells only, and where it has too few of those the
 * other rows grow.
 */

/** The most cells one change may have added for it; past that, the change is refused as before. */
export const MAX_MENDED = 5_000;

type Row = { cells: Y.XmlElement[]; element: Y.XmlElement };

const isElement = (node: unknown, name: string): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === name;

/** The table's rows, or null when it holds anything but rows of cells: that is for the gate to refuse. */
function rowsOf(table: Y.XmlElement): Row[] | null {
  const rows: Row[] = [];
  for (const element of table.toArray()) {
    if (!isElement(element, "tableRow")) return null;
    const cells = element.toArray();
    if (!cells.every((cell) => isElement(cell, "tableCell"))) return null;
    rows.push({ element, cells: cells as Y.XmlElement[] });
  }
  return rows;
}

/** Only paragraphs, with nothing in them. A cell without one is wrong in itself, and not to be tidied away. */
const isBlank = (cell: Y.XmlElement): boolean =>
  cell.length > 0 &&
  cell.toArray().every((p) => isElement(p, "paragraph") && p.toArray().every((text) => text instanceof Y.XmlText && text.length === 0));

/** The width most rows have; the larger of two as common. */
function usualWidth(rows: readonly Row[]): number {
  const seen = new Map<number, number>();
  for (const { cells } of rows) seen.set(cells.length, (seen.get(cells.length) ?? 0) + 1);
  return [...seen].reduce((best, [width, count]) => (count > best[1] || (count === best[1] && width > best[0]) ? [width, count] : best), [0, 0])[0]!;
}

const newId = (): string => `b_${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url")}`;

function emptyCell(header: boolean): Y.XmlElement {
  const cell = new Y.XmlElement("tableCell");
  cell.setAttribute("header", header as unknown as string);
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.setAttribute("id", newId());
  cell.insert(0, [paragraph]);
  return cell;
}

/** Whether a table has the same number of cells in every row, and at least one. */
export const isEven = (table: Y.XmlElement): boolean => {
  const rows = table.toArray();
  const width = rows[0] instanceof Y.XmlElement ? rows[0].length : 0;
  return width > 0 && rows.every((row) => row instanceof Y.XmlElement && row.length === width);
};

/**
 * Evens out a table, inside a transaction. `isNew`: whether an element came with the change, which tells which column was
 * added. Returns how many cells it added, or null when it can't be mended or would take more than `most`.
 */
export function mendTable(table: Y.XmlElement, isNew: (element: Y.XmlElement) => boolean, most: number): number | null {
  const rows = rowsOf(table);
  if (rows === null) return null;
  // One person removed some of the rows or columns, and the other the rest: a table has a cell at least.
  if (rows.length === 0) {
    const row = new Y.XmlElement("tableRow");
    row.insert(0, [emptyCell(false)]);
    table.insert(0, [row]);
    return 1;
  }
  const usual = Math.max(usualWidth(rows), 1);
  const width = rows.reduce((wide, { cells }) => (cells.length > usual ? Math.max(wide, cells.length - cells.filter(isBlank).length) : wide), usual);
  if (rows.reduce((n, { cells }) => n + Math.max(width - cells.length, 0), 0) > most) return null;

  // Where the change added a column, as a row that was there before and now is as wide as it should be has it.
  const wide = rows.find(({ element, cells }) => cells.length === width && !isNew(element));
  const columns = wide === undefined ? [] : wide.cells.flatMap((cell, i) => (isNew(cell) ? [i] : []));
  let added = 0;
  for (const { element, cells } of rows) {
    for (let i = cells.length - 1, extra = cells.length - width; extra > 0; i--) {
      if (!isBlank(cells[i]!)) continue;
      element.delete(i, 1);
      extra--;
    }
    const missing = width - cells.length;
    if (missing <= 0) continue;
    const header = cells.length > 0 && cells.every((cell) => (cell.getAttribute("header") as unknown) === true);
    if (missing === columns.length) for (const i of columns) element.insert(i, [emptyCell(header)]);
    else element.insert(cells.length, Array.from({ length: missing }, () => emptyCell(header)));
    added += missing;
  }
  return added;
}
