import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { MAX_FILLED } from "./table-html.ts";
import { cellAt, cellPos, squared, tablesKey, type Place } from "./tables.ts";

/**
 * Adding, moving and taking out a table's rows and columns (decision 0205). The app draws the buttons and menus; the
 * slash menu lists the same things in a cell. Each is one change, so one undo takes it back.
 *
 * A header row or column stays where it is: what is added at the top of a table with a header row becomes the header,
 * and what was there an ordinary row. Only deleting takes it away.
 */
export type TableLine = "row" | "column";
export type TableActionId = `${TableLine}-${"before" | "after" | "back" | "forward" | "header" | "delete"}`;
export type TableAction = {
  id: TableActionId;
  /** In the menu of a row or column, which says already which of the two it is. */
  label: string;
  /** By itself, as in the slash menu. */
  full: string;
};

const WORDS: Record<TableLine, { before: string; after: string; back: string; forward: string }> = {
  row: { before: "above", after: "below", back: "up", forward: "down" },
  column: { before: "left", after: "right", back: "left", forward: "right" },
};

/** Whether every cell of the first row, or column, is a header. */
const isHeader = (table: PMNode, line: TableLine): boolean => (line === "row" ? table.firstChild!.children : table.children.map((row) => row.firstChild!)).every((cell) => cell.attrs["header"] === true);

/** What can be done to the row or column holding the cursor, in the order menus list it; none outside a table. */
export function tableActions(state: EditorState, line: TableLine): TableAction[] {
  const at = cellAt(state.selection.$head);
  if (at === null) return [];
  const table = squared(at.table);
  const words = WORDS[line];
  const [index, count] = line === "row" ? [at.row, table.childCount] : [at.column, table.firstChild!.childCount];
  const action = (kind: "before" | "after" | "back" | "forward" | "header" | "delete", label: string, full: string): TableAction => ({ id: `${line}-${kind}`, label, full });
  return [
    action("before", `Insert ${words.before}`, `Insert ${line} ${words.before}`),
    action("after", `Insert ${words.after}`, `Insert ${line} ${words.after}`),
    ...(index > 0 ? [action("back", `Move ${words.back}`, `Move ${line} ${words.back}`)] : []),
    ...(index < count - 1 ? [action("forward", `Move ${words.forward}`, `Move ${line} ${words.forward}`)] : []),
    ...(index > 0 ? [] : isHeader(table, line) ? [action("header", "Stop using as a header", `Stop using ${line} as a header`)] : [action("header", "Use as a header", `Use ${line} as a header`)]),
    action("delete", `Delete ${line}`, `Delete ${line}`),
  ];
}

type Grid = PMNode[][];
const withHeader = (cell: PMNode, header: boolean): PMNode => (cell.attrs["header"] === header ? cell : cell.type.create({ ...cell.attrs, header }, cell.content, cell.marks));

/** Puts `grid` in the table's place, changing no more of it than differs, and the cursor in the cell at `row` and `column`. */
function write(tr: Transaction, at: Place, grid: Grid, row: number, column: number, offset: number | null): Transaction {
  const { table, tablePos } = at;
  const { tableRow } = table.type.schema.nodes;
  // A row whose cells are all as they were is the same one, so that the rest of the page is told of less.
  const old = new Map(table.children.map((r) => [r.firstChild, r]));
  const rows = grid.map((cells) => {
    const was = old.get(cells[0]!);
    return was !== undefined && was.childCount === cells.length && was.children.every((cell, i) => cell === cells[i]) ? was : tableRow!.create(null, cells);
  });
  let [start, end] = [0, 0];
  const shorter = Math.min(rows.length, table.childCount);
  while (start < shorter && rows[start] === table.child(start)) start++;
  while (end < shorter - start && rows[rows.length - 1 - end] === table.child(table.childCount - 1 - end)) end++;
  const before = tablePos + 1 + table.children.slice(0, start).reduce((n, r) => n + r.nodeSize, 0);
  const gone = table.children.slice(start, table.childCount - end).reduce((n, r) => n + r.nodeSize, 0);
  // Cells go out on purpose: `repaired` is not to put them back.
  tr.replaceWith(before, before + gone, Fragment.from(rows.slice(start, rows.length - end))).setMeta(tablesKey, true);
  const cell = cellPos(tr.doc, { ...at, row, column });
  return tr.setSelection(offset === null ? TextSelection.near(tr.doc.resolve(cell + 2)) : TextSelection.near(tr.doc.resolve(cell + offset)));
}

/** Takes the whole table out, leaving an empty line. */
function withoutTable(tr: Transaction, { table, tablePos }: Place): Transaction {
  tr.replaceWith(tablePos, tablePos + table.nodeSize, table.type.schema.nodes["paragraph"]!.create()).setMeta(tablesKey, true);
  return tr.setSelection(TextSelection.create(tr.doc, tablePos + 1));
}

const turned = (grid: Grid): Grid => grid[0]!.map((_, c) => grid.map((row) => row[c]!));

/** The cells with what `kind` does to the row at `index`, and where the row with the cursor then is. Columns are turned to rows first. */
function changed(rows: Grid, kind: string, index: number): { rows: Grid; index: number } | null {
  const top = rows[0]!.every((cell) => cell.attrs["header"] === true);
  const other = kind === "back" ? index - 1 : index + 1;
  let out: Grid;
  switch (kind) {
    case "before":
    case "after": {
      const place = kind === "before" ? index : index + 1;
      // As the cells beside it are, but for the header, which is set below.
      const blank = rows[index]!.map((cell, c) => withHeader(cell.type.create({ align: cell.attrs["align"] }, cell.type.schema.nodes["paragraph"]!.create()), inHeaderColumn(rows, c)));
      out = [...rows.slice(0, place), blank, ...rows.slice(place)];
      index = place;
      break;
    }
    case "back":
    case "forward":
      if (other < 0 || other >= rows.length) return null;
      out = [...rows];
      [out[index], out[other]] = [rows[other]!, rows[index]!];
      index = other;
      break;
    case "header":
      if (index !== 0) return null;
      // All of them headers, as some pasted tables have it: nothing says which are the row's, so the first column is left.
      if (rows.length > 1 && rows.every((row) => row.every((cell) => cell.attrs["header"] === true))) return { rows: rows.map((row) => row.map((cell, c) => withHeader(cell, c === 0 && row.length > 1))), index };
      return { rows: [rows[0]!.map((cell, c) => withHeader(cell, !top || inHeaderColumn(rows, c))), ...rows.slice(1)], index };
    default:
      return { rows: rows.filter((_, r) => r !== index), index: Math.min(index, rows.length - 2) };
  }
  // The header stays at the top: the row that came there has it, and the one that left is as the rows below are.
  if (top && out[0] !== rows[0]) out = out.map((row) => (row === out[0] ? row.map((cell) => withHeader(cell, true)) : row === rows[0] ? row.map((cell, c) => withHeader(cell, inHeaderColumn(rows, c))) : row));
  return { rows: out, index };
}
/** Whether the cells under the first are all headers: with one row, nothing says so. */
const inHeaderColumn = (rows: Grid, column: number): boolean => rows.length > 1 && rows.slice(1).every((row) => row[column]!.attrs["header"] === true);

/** The change an action makes at the cursor, or null where it can't be done. */
export function tableChange(state: EditorState, action: TableActionId, tr: Transaction = state.tr): Transaction | null {
  const at = cellAt(tr.selection.$head);
  if (at === null) return null;
  const [line, kind] = action.split("-") as [TableLine, string];
  const grid: Grid = squared(at.table).children.map((row) => [...row.children]);
  const column = line === "column";
  const done = changed(column ? turned(grid) : grid, kind, column ? at.column : at.row);
  if (done === null) return null;
  if (done.rows.length === 0) return withoutTable(tr, at);
  const after = column ? turned(done.rows) : done.rows;
  const size = (cells: Grid) => cells.length * cells[0]!.length;
  // As many as a paste may make (decision 0204); a larger one that is there can still be made smaller.
  if (size(after) > Math.max(size(grid), MAX_FILLED)) return null;
  const fresh = kind === "before" || kind === "after" || kind === "delete";
  const offset = fresh ? null : tr.selection.head - tr.selection.$head.before(at.cellDepth);
  return write(tr, at, after, column ? at.row : done.index, column ? done.index : at.column, offset);
}

/** Does it, where the page can be edited. False when it can't be done. */
export function runTableAction(editor: Editor, action: TableActionId): boolean {
  if (!editor.isEditable) return false;
  const tr = tableChange(editor.state, action);
  if (tr === null) return false;
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

/** Adds a row or column at the end of the table at `tablePos`, with the cursor in its first cell. */
export function growTable(editor: Editor, tablePos: number, line: TableLine): boolean {
  const table = tablePos < editor.state.doc.content.size ? editor.state.doc.nodeAt(tablePos) : null;
  if (!editor.isEditable || table?.type.name !== "table") return false;
  const tr = editor.state.tr;
  const row = line === "row" ? table.childCount - 1 : 0;
  const cell = cellPos(tr.doc, { table, tablePos, row, column: table.child(row).childCount - 1, cellDepth: 0 });
  tr.setSelection(TextSelection.near(tr.doc.resolve(cell + 2)));
  const made = tableChange(editor.state, `${line}-after`, tr);
  if (made === null) return false;
  if (line === "row") made.setSelection(TextSelection.near(made.doc.resolve(cellPos(made.doc, { table, tablePos, row: row + 1, column: 0, cellDepth: 0 }) + 2)));
  editor.view.dispatch(made.scrollIntoView());
  return true;
}

/** The table, row and column of the cursor, and where its cell is; null outside a table. */
export function tableAtCursor(state: EditorState): { tablePos: number; row: number; column: number; cellPos: number } | null {
  const at = cellAt(state.selection.$head);
  return at === null ? null : { tablePos: at.tablePos, row: at.row, column: at.column, cellPos: cellPos(state.doc, at) };
}
