import { Extension, type Editor } from "@tiptap/core";
import { Fragment, type Node as PMNode, type ResolvedPos } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";

/**
 * Keyboard behaviour for M1's blocks (M1 plan, step 7):
 *   Mod-B, Mod-I, Mod-U, Mod-Shift-X, Mod-E   bold, italic, underline, strike, inline code
 *   Enter            in a list item or to-do: a new item (unchecked); in an empty one: leave the list
 *   Tab, Shift-Tab   in a table: next or previous cell (Tab in the last cell adds a row); in a list: indent, outdent
 *   Backspace        at the start of an item: outdent it; at the start of a heading: make it a paragraph
 *   Mod-Enter        in a to-do: check or uncheck it
 */
const ITEMS = ["listItem", "todo"] as const;

/** The list item or to-do whose first-level paragraph holds the cursor, with its depth. */
function itemAt($from: ResolvedPos): { name: (typeof ITEMS)[number]; depth: number } | null {
  if ($from.depth < 2 || $from.parent.type.name !== "paragraph") return null;
  const item = $from.node(-1);
  return (ITEMS as readonly string[]).includes(item.type.name) ? { name: item.type.name as (typeof ITEMS)[number], depth: $from.depth - 1 } : null;
}

function enter(editor: Editor): boolean {
  const { $from, empty } = editor.state.selection;
  const item = empty ? itemAt($from) : null;
  if (item === null) return false;
  if ($from.parent.content.size === 0 && $from.node(item.depth).childCount === 1) return leaveItem(editor, item.name);
  return editor.commands.splitListItem(item.name, item.name === "todo" ? { checked: false } : {});
}

/** Outdent an item; an item that can't go further out becomes a plain paragraph. */
function leaveItem(editor: Editor, name: string): boolean {
  return editor.commands.liftListItem(name) || editor.commands.lift(name);
}

function backspace(editor: Editor): boolean {
  const { $from, empty } = editor.state.selection;
  if (!empty || $from.parentOffset !== 0) return false;
  if ($from.parent.type.name === "heading") return editor.commands.setNode("paragraph");
  const item = itemAt($from);
  if (item === null || $from.index(item.depth) !== 0) return false;
  return leaveItem(editor, item.name);
}

/** Cells of the table around the cursor, in reading order, with the cursor's cell index. */
function tableCells(editor: Editor): { table: PMNode; tablePos: number; cells: number[]; at: number } | null {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name !== "table") continue;
    const table = $from.node(d);
    const tablePos = $from.before(d);
    const cells: number[] = [];
    table.forEach((row, rowOffset) => row.forEach((_cell, cellOffset) => cells.push(tablePos + 1 + rowOffset + 1 + cellOffset)));
    const cellDepth = d + 2;
    const at = cells.indexOf($from.before(cellDepth));
    return { table, tablePos, cells, at };
  }
  return null;
}

function moveCell(editor: Editor, direction: 1 | -1): boolean {
  const found = tableCells(editor);
  if (found === null) return false;
  const { table, tablePos, cells, at } = found;
  let target = at + direction;
  let tr = editor.state.tr;
  if (target < 0) return true;
  if (target >= cells.length) {
    // Tab in the last cell adds a row of empty cells, as wide as the last row.
    const last = table.lastChild!;
    const { tableRow, tableCell, paragraph } = editor.schema.nodes;
    const row = tableRow!.create(null, Fragment.fromArray(Array.from({ length: last.childCount }, () => tableCell!.create(null, paragraph!.create()))));
    const end = tablePos + table.nodeSize - 1;
    tr = tr.insert(end, row);
    target = cells.length;
    cells.push(end + 1);
  }
  // The cursor goes to the end of the cell's first paragraph, ready to carry on typing.
  const cell = tr.doc.nodeAt(cells[target]!)!;
  tr.setSelection(TextSelection.create(tr.doc, cells[target]! + 2 + cell.firstChild!.content.size));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

function toggleTodo(editor: Editor): boolean {
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === "todo") {
      editor.view.dispatch(editor.state.tr.setNodeAttribute($from.before(d), "checked", node.attrs["checked"] !== true));
      return true;
    }
  }
  return false;
}

export const EditingKeymap = Extension.create({
  name: "editingKeymap",

  addKeyboardShortcuts() {
    const editor = this.editor;
    return {
      "Mod-b": () => editor.commands.toggleMark("bold"),
      "Mod-i": () => editor.commands.toggleMark("italic"),
      "Mod-u": () => editor.commands.toggleMark("underline"),
      "Mod-Shift-x": () => editor.commands.toggleMark("strike"),
      "Mod-e": () => editor.commands.toggleMark("inlineCode"),
      Enter: () => enter(editor),
      Tab: () => moveCell(editor, 1) || editor.commands.sinkListItem("listItem") || editor.commands.sinkListItem("todo"),
      "Shift-Tab": () => moveCell(editor, -1) || editor.commands.liftListItem("listItem") || editor.commands.liftListItem("todo"),
      Backspace: () => backspace(editor),
      "Mod-Enter": () => toggleTodo(editor),
    };
  },
});
