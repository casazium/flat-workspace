import { Extension } from "@tiptap/core";
import { DOMSerializer, Fragment, Slice, type Node as PMNode, type ResolvedPos, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Selection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { CELLS_BEFORE, MAX_FILLED, clipboardParser, forCell } from "./table-html.ts";

/**
 * Keeps tables whole while they're edited (decision 0204). Every row of a table has as many cells as the others: the page
 * service refuses a page where one doesn't, and the page then stops saving. ProseMirror knows nothing of that rule, so
 * pasting, and deleting or typing over a selection that runs across cells, could break it.
 *
 *   Delete, or typing, across cells    empties what is selected, and the cells stay (`repaired`)
 *   Delete again, on whole rows        removes them once they are empty, and the table with the last of them
 *   copying across cells               copies whole rows, the cells that aren't selected empty
 *   pasting a table in a cell          fills the cells from there on, adding rows and columns as needed; blanks change nothing
 *   pasting anything else in a cell    adds it as paragraphs; what a cell can't hold goes below the table
 */
export const tablesKey = new PluginKey("tables");

export type Place = { table: PMNode; tablePos: number; row: number; column: number; cellDepth: number };

/** The cell a position is in. */
export function cellAt($pos: ResolvedPos): Place | null {
  for (let d = $pos.depth; d > 2; d--) {
    if ($pos.node(d).type.name !== "tableCell") continue;
    return { table: $pos.node(d - 2), tablePos: $pos.before(d - 2), row: $pos.index(d - 2), column: $pos.index(d - 1), cellDepth: d };
  }
  return null;
}

/** Where the table around a position starts. */
function tableAround($pos: ResolvedPos): number | null {
  for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type.name === "table") return $pos.before(d);
  return null;
}

/** Both ends' cells, when they are different cells of one table. */
function across($from: ResolvedPos, $to: ResolvedPos): { from: Place; to: Place } | null {
  const [from, to] = [cellAt($from), cellAt($to)];
  return from !== null && to !== null && from.tablePos === to.tablePos && (from.row !== to.row || from.column !== to.column) ? { from, to } : null;
}

/** Where a place's cell is in `doc`, its table being where it was. */
export function cellPos(doc: PMNode, { tablePos, row, column }: Place): number {
  const table = doc.nodeAt(tablePos)!;
  const sizes = (nodes: readonly PMNode[]): number => nodes.reduce((n, node) => n + node.nodeSize, 0);
  return tablePos + 2 + sizes(table.children.slice(0, row)) + sizes(table.child(row).children.slice(0, column));
}

const emptyCell = (schema: Schema, like?: PMNode | null): PMNode => schema.nodes["tableCell"]!.create({ header: like?.attrs["header"] === true, align: like?.attrs["align"] ?? null }, schema.nodes["paragraph"]!.create());
const emptyCells = (schema: Schema, count: number): PMNode[] => Array.from({ length: Math.max(count, 0) }, () => emptyCell(schema));
/** Nothing in it but spaces. */
const blank = (node: PMNode): boolean => node.textContent.trim() === "" && !node.children.some((p) => (p.inlineContent ? p.children.some((n) => !n.isText && n.type.name !== "hardBreak") : true));
const widthOf = (table: PMNode): number => table.children.reduce((most, row) => Math.max(most, row.childCount), 0);

/** The table with every row as wide as the widest, and a paragraph in every cell; itself when it is so already. */
export function squared(table: PMNode, width = widthOf(table)): PMNode {
  const { schema } = table.type;
  if (table.children.every((row) => row.childCount === width && row.children.every((cell) => cell.childCount > 0))) return table;
  return table.copy(Fragment.from(table.children.map((row) => row.copy(Fragment.from([...row.children.map((cell) => (cell.childCount > 0 ? cell : cell.copy(Fragment.from(schema.nodes["paragraph"]!.create())))), ...emptyCells(schema, width - row.childCount)])))));
}
const squareAll = (content: Fragment): Fragment =>
  Fragment.from(content.content.map((node) => (node.type.name === "table" ? squared(node) : node.isLeaf || node.inlineContent ? node : node.copy(squareAll(node.content)))));

/** How deep in a slice's open side a table is, or -1. */
function openTable(slice: Slice, side: "firstChild" | "lastChild"): number {
  const open = side === "firstChild" ? slice.openStart : slice.openEnd;
  let node = slice.content[side];
  for (let depth = 0; node !== null && depth < open; depth++, node = node[side]) if (node.type.name === "table") return depth;
  return -1;
}
const edit = (content: Fragment, depth: number, side: "firstChild" | "lastChild", change: (node: PMNode) => PMNode): Fragment => {
  const node = content[side]!;
  return content.replaceChild(side === "firstChild" ? 0 : content.childCount - 1, depth === 0 ? change(node) : node.copy(edit(node.content, depth - 1, side, change)));
};

/** A slice of a table's rows or cells has them without the table: the same slice with it. */
function inTable(slice: Slice): Slice {
  const first = slice.content.firstChild;
  if (first === null || (first.type.name !== "tableRow" && first.type.name !== "tableCell")) return slice;
  const { table, tableRow } = first.type.schema.nodes;
  // Anything else beside them has no place in a table: ProseMirror finds it one.
  if (!slice.content.content.every((node) => node.type === first.type)) return slice;
  const inRow = first.type === tableRow;
  return new Slice(Fragment.from(table!.create(null, inRow ? slice.content : tableRow!.create(null, slice.content))), slice.openStart + (inRow ? 1 : 2), slice.openEnd + (inRow ? 1 : 2));
}

/**
 * A slice that starts or ends inside a table, with that table whole: cells before the first and after the last are empty.
 * One taken from inside a single cell is left as it is. `widths`: how wide the tables at its start and end are in the
 * page it is copied from; without them, as wide as their widest row.
 */
export function wholeTables(given: Slice, widths: { start?: number; end?: number } = {}): Slice {
  const slice = inTable(given);
  let { content, openStart, openEnd } = slice;
  const [start, end] = [openTable(slice, "firstChild"), openTable(slice, "lastChild")];
  const sole = (depth: number): PMNode | null => {
    let node = content;
    for (let d = 0; d < depth; d++) {
      if (node.childCount !== 1) return null;
      node = node.firstChild!.content;
    }
    return node.childCount === 1 ? node.firstChild : null;
  };
  const same = start !== -1 && start === end ? sole(start) : null;
  // Both ends in one row: a row of just those cells. In one cell, its text is what was copied.
  const oneRow = same !== null && same.childCount === 1;
  if (oneRow && same.firstChild!.childCount === 1) return given;
  if (start !== -1) {
    content = edit(content, start, "firstChild", (table) => {
      const first = table.firstChild!;
      const width = oneRow ? first.childCount : (widths.start ?? widthOf(table));
      return table.copy(table.content.replaceChild(0, first.copy(Fragment.from([...emptyCells(table.type.schema, width - first.childCount), ...first.children]))));
    });
    openStart = start;
  }
  if (end !== -1) {
    content = edit(content, end, "lastChild", (table) => squared(table, Math.max(widthOf(table), oneRow ? 0 : (widths.end ?? 0))));
    openEnd = end;
  }
  const square = squareAll(content);
  return start === -1 && end === -1 && square.eq(content) ? given : new Slice(square, openStart, openEnd);
}

/** Whether there is text, a picture or the like in it, and not just empty blocks. */
function hasContent(content: Fragment): boolean {
  let found = false;
  content.descendants((node) => {
    found ||= node.isLeaf;
    return !found;
  });
  return found;
}

/** The same content with its text and atoms gone: cells that are kept but emptied. */
function hollow(content: Fragment): Fragment {
  const out: PMNode[] = [];
  content.forEach((node) => {
    if (node.inlineContent) out.push(node.copy(Fragment.empty));
    // One empty paragraph is enough for a cell.
    else if (node.type.name === "tableCell") out.push(node.copy(Fragment.from(node.lastChild!.copy(Fragment.empty))));
    else out.push(node.copy(hollow(node.content)));
  });
  return Fragment.from(out);
}

/**
 * Puts back the cells a change took out between its ends: what was selected across cells is emptied instead. Returns where
 * they went, which is where the first cell now ends.
 */
function putBack(tr: Transaction, step: ReplaceStep, doc: PMNode, map: (pos: number, side: 1 | -1) => number): number | null {
  if (step.from === step.to) return null;
  const [$from, $to] = [doc.resolve(step.from), doc.resolve(step.to)];
  // ProseMirror takes whole cells or rows out when a selection covers them, so an end can be between two.
  const inside = tableAround($to);
  if (inside === null) return null;
  if (inside !== tableAround($from)) {
    // From above the table into it: cells before the one it ends in, so that those after it stay in their columns.
    const [ending, now] = [cellAt($to), cellAt(tr.doc.resolve(map(step.to, 1)))];
    if (ending === null || now === null || now.column !== 0) return null;
    const $now = tr.doc.resolve(map(step.to, 1));
    const more = Math.min(ending.column, widthOf(ending.table) - $now.node(now.cellDepth - 1).childCount);
    if (more > 0) tr.insert($now.before(now.cellDepth), emptyCells(tr.doc.type.schema, more));
    return null;
  }
  if ($from.sameParent($to) && $from.parent.type.name !== "table" && $from.parent.type.name !== "tableRow") return null;
  if (cellAt($from) !== null && across($from, $to) === null) return null;
  const taken = doc.slice(step.from, step.to);
  const back = new Slice(hollow(taken.content), taken.openStart, taken.openEnd);
  if (!hasContent(step.slice.content)) {
    // Nothing took its place but what joins the two ends, so all of it can go back as it was, empty.
    const from = map(step.from, -1);
    return tr.maybeStep(new ReplaceStep(from, map(step.to, 1), back)).failed === null ? from : null;
  }
  const pos = map(step.to, 1);
  const $pos = tr.doc.resolve(pos);
  if ($from.depth !== $to.depth || $pos.depth !== $to.depth || tableAround($pos) === null) return null;
  return tr.maybeStep(new ReplaceStep(pos, pos, back)).failed === null ? pos : null;
}

/** The tables a local change touched, by where they are now. */
function touched(transactions: readonly Transaction[], doc: PMNode): number[] {
  const found = new Set<number>();
  transactions.forEach((tr, t) => {
    tr.mapping.maps.forEach((stepMap, s) => {
      const later = (pos: number, side: 1 | -1) => transactions.slice(t + 1).reduce((at, next) => next.mapping.map(at, side), tr.mapping.slice(s + 1).map(pos, side));
      stepMap.forEach((_a, _b, start, end) => {
        const from = Math.max(Math.min(later(start, -1), doc.content.size), 0);
        const to = Math.max(Math.min(later(end, 1), doc.content.size), from);
        for (const $pos of [doc.resolve(from), doc.resolve(to)]) for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type.name === "table") found.add($pos.before(d));
        doc.nodesBetween(from, to, (node, pos) => {
          if (node.type.name === "table") found.add(pos);
          return !node.inlineContent && node.type.name !== "table";
        });
      });
    });
  });
  return [...found].sort((a, b) => b - a);
}

/** Whether a change could alter a table's cells: typing inside one block can't. */
const mayReshape = (tr: Transaction): boolean =>
  tr.docChanged &&
  tr.getMeta(tablesKey) === undefined &&
  tr.getMeta(ySyncPluginKey)?.isChangeOrigin !== true &&
  tr.steps.some((step, i) => {
    if (!(step instanceof ReplaceStep)) return step instanceof ReplaceAroundStep;
    const $from = tr.docs[i]!.resolve(step.from);
    return !$from.parent.inlineContent || !$from.sameParent(tr.docs[i]!.resolve(step.to)) || step.slice.content.content.some((n) => !n.isInline);
  });

function repaired(transactions: readonly Transaction[], state: EditorState): Transaction | null {
  const local = transactions.filter(mayReshape);
  if (local.length === 0) return null;
  const tr = state.tr;
  for (const change of local) {
    const after = transactions.slice(transactions.indexOf(change) + 1);
    for (const [i, step] of change.steps.entries()) {
      if (!(step instanceof ReplaceStep)) continue;
      const pos = putBack(tr, step, change.docs[i]!, (at, side) => tr.mapping.map(after.reduce((p, next) => next.mapping.map(p, side), change.mapping.slice(i).map(at, side)), side));
      // The cursor was at the end of what took the selection's place, and stays there instead of moving to the last cell.
      if (pos !== null && state.selection.empty && Math.abs(state.selection.head - pos) <= 4) tr.setSelection(TextSelection.near(tr.doc.resolve(pos), 1));
    }
  }
  for (const pos of touched([...transactions, tr], tr.doc)) {
    const table = tr.doc.nodeAt(pos)!;
    const whole = squared(table);
    if (whole === table) continue;
    // From the last row up, so that positions above stay as they are.
    let end = pos + table.nodeSize - 1;
    for (let r = table.childCount - 1; r >= 0; r--) {
      const row = table.child(r);
      const more = emptyCells(table.type.schema, whole.firstChild!.childCount - row.childCount);
      if (more.length > 0) tr.insert(end - 1, more);
      end -= row.nodeSize;
    }
  }
  return tr.docChanged ? tr.setMeta(tablesKey, true) : null;
}

/** Removes the rows a selection covers whole, when they are all empty: null when it isn't so. */
export function removeEmptyRows(state: EditorState): Transaction | null {
  const { $from, $to } = state.selection;
  const ends = across($from, $to);
  if (ends === null || ends.from.column !== 0 || ends.to.column !== ends.to.table.child(ends.to.row).childCount - 1) return null;
  const { table, tablePos } = ends.from;
  const rows = table.children.slice(ends.from.row, ends.to.row + 1);
  if (!rows.every((row) => row.children.every(blank))) return null;
  const tr = state.tr.setMeta(tablesKey, true);
  if (rows.length === table.childCount) {
    tr.replaceWith(tablePos, tablePos + table.nodeSize, state.schema.nodes["paragraph"]!.create());
    return tr.setSelection(TextSelection.create(tr.doc, tablePos + 1));
  }
  const start = tablePos + 1 + table.children.slice(0, ends.from.row).reduce((n, row) => n + row.nodeSize, 0);
  tr.delete(start, start + rows.reduce((n, row) => n + row.nodeSize, 0));
  return tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(start + 2, tablePos + 1 + tr.doc.nodeAt(tablePos)!.content.size - 1)), ends.from.row < table.childCount - rows.length ? 1 : -1));
}

/** The table a slice is, when there is nothing else in it, be it in a list or a quote. */
function onlyTable(slice: Slice): PMNode | null {
  if (openTable(slice, "firstChild") !== -1 || openTable(slice, "lastChild") !== -1) return null;
  let blocks: readonly PMNode[] = slice.content.content;
  for (;;) {
    const full = blocks.filter((node) => node.isLeaf || (node.inlineContent ? node.textContent.trim() !== "" || node.children.some((n) => !n.isText) : node.childCount > 0));
    if (full.length !== 1 || full[0]!.isLeaf || full[0]!.inlineContent) return null;
    if (full[0]!.type.name === "table") return full[0]!;
    blocks = full[0]!.children;
  }
}

/** Writes a table's cells over those from `at` on, or from `before` cells to the left of it, which were added in copying. Cells keep being headers or not; new ones are as their row or column is. */
function filled(tr: Transaction, at: Place, source: PMNode, before: number): Transaction | null {
  const { table, tablePos, row } = at;
  const column = Math.max(at.column - before, 0);
  const { schema } = table.type;
  const { tableRow } = schema.nodes;
  const width = Math.max(widthOf(table), column + widthOf(source));
  const height = Math.max(table.childCount, row + source.childCount);
  // A long table pasted in a wide one: too many cells to make, so it is pasted as it would be elsewhere.
  if (width * height > MAX_FILLED) return null;
  const rows = Array.from({ length: height }, (_, r) => {
    const old = r < table.childCount ? table.child(r) : null;
    const cells = Array.from({ length: width }, (_, c) => {
      const there = old?.maybeChild(c) ?? null;
      const wasHeader = old !== null ? old.lastChild!.attrs["header"] === true : false;
      const cell = there ?? emptyCell(schema, { attrs: { header: wasHeader, align: null } } as unknown as PMNode);
      const from = r >= row && c >= column ? (source.maybeChild(r - row)?.maybeChild(c - column) ?? null) : null;
      // A blank cell takes nothing away: copying part of a row leaves the rest of it blank.
      return from === null || blank(from) ? cell : cell.copy(from.content);
    });
    return old === null ? tableRow!.create(null, cells) : old.copy(Fragment.from(cells));
  });
  tr.replaceWith(tablePos, tablePos + table.nodeSize, table.copy(Fragment.from(rows)));
  // The cursor goes after the last cell that was pasted.
  const last = rows[row + source.childCount - 1]!;
  const above = rows.slice(0, row + source.childCount - 1).reduce((n, r) => n + r.nodeSize, 0);
  const end = tablePos + 1 + above + 1 + last.children.slice(0, column + widthOf(source)).reduce((n, c) => n + c.nodeSize, 0);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(end - 1), -1));
}

/** Pasting with the cursor in a cell, or a selection that starts in one and ends in the same table; null to paste as usual. */
export function pasteInCell(state: EditorState, slice: Slice, before = 0): Transaction | null {
  const { $from, $to } = state.selection;
  const [from, to] = [cellAt($from), cellAt($to)];
  if (from === null || to === null || from.tablePos !== to.tablePos) return null;
  const table = onlyTable(slice);
  const tr = state.tr;
  if (table !== null && (table.childCount > 1 || table.firstChild!.childCount > 1)) return filled(tr, from, table, before);
  const blocks = table === null ? slice.content.content : table.firstChild!.firstChild!.children;
  if (table === null && blocks.every((n) => n.isInline || n.type.name === "paragraph")) return null;
  const inside = openTable(slice, "firstChild");
  // Copied from inside one cell: ProseMirror puts its text in this one.
  if (inside !== -1 && inside === openTable(slice, "lastChild")) return null;
  const { paragraphs, rest } = forCell(state.schema, blocks);
  // Whatever holds a table can hold any block after it.
  tr.insert(from.tablePos + from.table.nodeSize, rest);
  const kept = paragraphs.some((p) => p.childCount > 0) ? paragraphs : [];
  if (kept.length > 0) tr.replaceSelection(new Slice(Fragment.from(kept), 1, 1));
  else if (!state.selection.empty) tr.deleteSelection();
  return tr;
}

/** The cursor nearest to a place in a cell, and in that cell: at its edge, the next one's text can be as near. */
function cursorInCell(doc: PMNode, pos: number): Selection {
  const $pos = doc.resolve(pos);
  const ahead = TextSelection.near($pos);
  return across($pos, ahead.$from) === null ? ahead : TextSelection.near($pos, -1);
}

/** Dropping in a cell is as pasting there, once what was dragged is out of its old place. */
export function dropInCell(view: EditorView, pos: number, slice: Slice, moved: boolean, before: number): boolean {
  const at = (state: EditorState, where: number) => state.apply(state.tr.setSelection(cursorInCell(state.doc, where)));
  if (slice.size === 0 || cellAt(view.state.doc.resolve(pos)) === null || pasteInCell(at(view.state, pos), slice, before) === null) return false;
  let where = pos;
  if (moved) {
    const out = view.state.tr;
    const { node } = view.dragging as unknown as { node?: { replace(tr: Transaction): void } };
    if (node) node.replace(out);
    else out.deleteSelection();
    const done = view.state.applyTransaction(out);
    where = done.transactions.reduce((p, tr) => tr.mapping.map(p), pos);
    view.dispatch(out);
  }
  view.dispatch(view.state.tr.setSelection(cursorInCell(view.state.doc, where)));
  const tr = pasteInCell(view.state, slice, before);
  if (tr !== null) view.dispatch(tr.setMeta("uiEvent", "drop"));
  return true;
}

export const Tables = Extension.create({
  name: "tables",

  addProseMirrorPlugins() {
    const editor = this.editor;
    const { schema } = editor;
    /** How many empty cells were put before the first of what was last copied, dragged or read to be pasted. */
    let before = 0;
    const serializer = DOMSerializer.fromSchema(schema);
    const clipboardSerializer = Object.assign(Object.create(serializer) as DOMSerializer, {
      serializeFragment(...args: Parameters<DOMSerializer["serializeFragment"]>) {
        const dom = serializer.serializeFragment(...args);
        if (before > 0) (dom as unknown as ParentNode).querySelector("table")?.setAttribute(CELLS_BEFORE, String(before));
        return dom;
      },
    });
    return [
      new Plugin({
        key: tablesKey,
        props: {
          clipboardParser: clipboardParser(schema, (cells) => (before = cells)),
          clipboardSerializer,
          transformCopied: (slice, view) => {
            const { $from, $to } = view.state.selection;
            const [from, to] = [cellAt($from), cellAt($to)];
            const oneRow = from !== null && to !== null && from.tablePos === to.tablePos && from.row === to.row;
            before = from === null || oneRow ? 0 : from.column;
            return wholeTables(slice, { ...(from === null ? {} : { start: widthOf(from.table) }), ...(to === null ? {} : { end: widthOf(to.table) }) });
          },
          transformPasted: (slice) => wholeTables(slice),
          handlePaste: (view, _event, slice) => {
            const tr = pasteInCell(view.state, slice, before);
            if (tr === null) return false;
            view.dispatch(tr.scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"));
            return true;
          },
          handleDrop: (view, event, slice, moved) => {
            const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
            return at !== null && dropInCell(view, at.pos, slice, moved, before);
          },
          handleKeyDown: (view, event) => {
            const { $from, $to } = view.state.selection;
            if (event.key === "Enter" && tableAround($from) !== tableAround($to)) {
              // From outside a table into it: once what is selected is out, there is no line to split.
              view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
              return true;
            }
            if (event.key !== "Backspace" && event.key !== "Delete") return false;
            const ends = across($from, $to);
            if (ends === null) return false;
            const rows = removeEmptyRows(view.state);
            if (rows !== null) {
              view.dispatch(rows.scrollIntoView());
              return true;
            }
            view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
            // The cells stay selected, so pressing it again on whole rows removes them.
            const last = cellPos(view.state.doc, ends.to);
            const { doc, selection, tr } = view.state;
            view.dispatch(tr.setSelection(TextSelection.create(doc, selection.from, TextSelection.near(doc.resolve(last + doc.nodeAt(last)!.nodeSize - 1), -1).head)));
            return true;
          },
        },
        appendTransaction: (transactions, _before, state) => (editor.isEditable ? repaired(transactions, state) : null),
      }),
    ];
  },
});
