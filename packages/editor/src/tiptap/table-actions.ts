import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { MAX_FILLED } from "./table-html.ts";
import { cellAt, cellPos, squared, tablesKey, type Place } from "./tables.ts";

/**
 * Adding, moving and taking out a table's rows and columns (decision 0205). The app draws the buttons and menus; the
 * slash menu lists the same things in a cell. One undo takes each back.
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
/** What a change does: the rows after it, of the cells there were and new ones, which cells there were turn into headers or back, and where the cursor's row then is. */
type Change = { rows: Grid; headers: Map<PMNode, boolean>; index: number };
const isHead = (cell: PMNode): boolean => cell.attrs["header"] === true;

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

/** What `kind` does to the row at `index`; null where it can't be done. Columns are turned to rows first. */
function changed(rows: Grid, kind: string, index: number): Change | null {
  const top = rows[0]!.every(isHead);
  const headers = new Map<PMNode, boolean>();
  const turn = (cells: PMNode[], header: (column: number) => boolean) => cells.forEach((cell, c) => isHead(cell) !== header(c) && headers.set(cell, header(c)));
  const asBelow = (column: number) => inHeaderColumn(rows, column);
  const other = kind === "back" ? index - 1 : index + 1;
  const out = [...rows];
  switch (kind) {
    case "before":
    case "after":
      if (kind === "after") index++;
      // As the cells beside it are. At the top of a table with a header row, it is the header.
      out.splice(index, 0, rows[kind === "after" ? index - 1 : index]!.map((cell, c) => cell.type.create({ align: cell.attrs["align"], header: (top && index === 0) || asBelow(c) }, cell.type.schema.nodes["paragraph"]!.create())));
      break;
    case "back":
    case "forward":
      if (other < 0 || other >= rows.length) return null;
      [out[index], out[other]] = [rows[other]!, rows[index]!];
      index = other;
      break;
    case "header":
      if (index !== 0) return null;
      // All of them headers, as some pasted tables have it: nothing says which are the row's, so the first column is left.
      if (rows.length > 1 && rows.every((row) => row.every(isHead))) for (const row of rows) turn(row, (c) => c === 0 && row.length > 1);
      else turn(rows[0]!, (c) => !top || asBelow(c));
      break;
    default:
      out.splice(index, 1);
      return { rows: out, headers, index: Math.min(index, rows.length - 2) };
  }
  // The header stays at the top: the row that came there has it, and the one that left is as the rows below are.
  if (top && out[0] !== rows[0]) {
    if (rows.includes(out[0]!)) turn(out[0]!, () => true);
    turn(rows[0]!, asBelow);
  }
  return { rows: out, headers, index };
}
/** Whether the cells under the first are all headers: with one row, nothing says so. */
const inHeaderColumn = (rows: Grid, column: number): boolean => rows.length > 1 && rows.slice(1).every((row) => isHead(row[column]!));

/**
 * Does an action at the cursor, in `tr` with what is in it already, and then `after`; false where it can't be done, and
 * then nothing is. Cells turn into headers or back first, and by themselves: when a cell changes in the same step as one
 * is put in beside it, the shared document is written as if the new cell were the old one with its words taken out, and
 * what another person types in it meanwhile lands there. One undo takes both back.
 */
export function applyTableAction(editor: Editor, action: TableActionId, tr: Transaction = editor.state.tr, after: (tr: Transaction) => void = () => {}): boolean {
  const at = editor.isEditable ? cellAt(tr.selection.$head) : null;
  if (at === null) return false;
  const [line, kind] = action.split("-") as [TableLine, string];
  const grid = gridOf(at.table);
  const column = line === "column";
  const done = changed(column ? turned(grid) : grid, kind, column ? at.column : at.row);
  if (done === null) return false;
  if (done.rows.length === 0) {
    editor.view.dispatch(withoutTable(tr, at).scrollIntoView());
    return true;
  }
  const out = column ? turned(done.rows) : done.rows;
  const size = (cells: Grid) => cells.length * cells[0]!.length;
  // As many as a paste may make (decision 0204); a larger one that is there can still be made smaller.
  if (size(out) > Math.max(size(grid), MAX_FILLED)) return false;
  const offset = ["before", "after", "delete"].includes(kind) ? null : tr.selection.head - tr.selection.$head.before(at.cellDepth);
  const places = new Map(grid.flatMap((row, r) => row.map((cell, c) => [cell, [r, c]] as const)));
  let pos = at.tablePos + 1;
  for (const row of at.table.children) {
    let cellAtPos = pos + 1;
    for (const cell of row.children) {
      const header = done.headers.get(cell);
      if (header !== undefined) tr.setNodeMarkup(cellAtPos, null, { ...cell.attrs, header });
      cellAtPos += cell.nodeSize;
    }
    pos += row.nodeSize;
  }
  if (done.headers.size > 0) {
    editor.view.dispatch(tr.scrollIntoView());
    tr = editor.state.tr;
    // The next step joins this one for undo, however long this took: a large table on a slow phone can pass the time
    // that changes are joined within.
    const undo = (yUndoPluginKey.getState(editor.state) as { undoManager: { lastChange: number } } | undefined)?.undoManager;
    if (undo !== undefined && undo.lastChange > 0) undo.lastChange = Date.now();
  }
  // The same cells, as they now are.
  const table = tr.doc.nodeAt(at.tablePos)!;
  const now = gridOf(table);
  const made = out.map((row) => row.map((cell) => {
    const place = places.get(cell);
    return place === undefined ? cell : now[place[0]]![place[1]]!;
  }));
  write(tr, { ...at, table }, made, column ? at.row : done.index, column ? done.index : at.column, offset);
  after(tr);
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}
const gridOf = (table: PMNode): Grid => squared(table).children.map((row) => [...row.children]);

/** Does it, where the page can be edited. False when it can't be done. */
export const runTableAction = (editor: Editor, action: TableActionId): boolean => applyTableAction(editor, action);

/** Adds a row or column at the end of the table at `tablePos`, with the cursor in its first cell. */
export function growTable(editor: Editor, tablePos: number, line: TableLine): boolean {
  const table = tablePos < editor.state.doc.content.size ? editor.state.doc.nodeAt(tablePos) : null;
  if (table?.type.name !== "table") return false;
  const tr = editor.state.tr;
  const row = line === "row" ? table.childCount - 1 : 0;
  const cell = cellPos(tr.doc, { table, tablePos, row, column: table.child(row).childCount - 1, cellDepth: 0 });
  tr.setSelection(TextSelection.near(tr.doc.resolve(cell + 2)));
  return applyTableAction(editor, `${line}-after`, tr, (made) => {
    if (line === "row") made.setSelection(TextSelection.near(made.doc.resolve(cellPos(made.doc, { table, tablePos, row: row + 1, column: 0, cellDepth: 0 }) + 2)));
  });
}

/** The table, row and column of the cursor, and where its cell is; null outside a table. */
export function tableAtCursor(state: EditorState): { tablePos: number; row: number; column: number; cellPos: number } | null {
  const at = cellAt(state.selection.$head);
  return at === null ? null : { tablePos: at.tablePos, row: at.row, column: at.column, cellPos: cellPos(state.doc, at) };
}
