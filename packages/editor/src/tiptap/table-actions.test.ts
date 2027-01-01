// @vitest-environment happy-dom
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { BODY, parseDoc, yDocToDoc } from "../index.ts";
import { cursorIn, mountBlocks, p, unmountAll, type Mounted } from "./setup.ts";
import { runSlashItem, slashState } from "./slash.ts";
import { growTable, runTableAction, tableActions, tableAtCursor, type TableActionId } from "./table-actions.ts";
import { MAX_FILLED } from "./table-html.ts";

/** Adding, moving and taking out rows and columns (decision 0205). */
afterEach(unmountAll);

type Editor = Mounted["editor"];
let n = 0;
/** "*" after a cell's text makes it a header; "|" parts its paragraphs. */
const cell = (text: string, align: string | null = null) => ({ type: "tableCell", attrs: { header: text.endsWith("*"), align }, content: text.replace("*", "").split("|").map((t) => p(t, `c_${n++}`)) });
const table = (rows: string[][], aligns: (string | null)[] = []) => ({ type: "table", attrs: { id: `t_${n++}` }, content: rows.map((r) => ({ type: "tableRow", content: r.map((t, c) => cell(t, aligns[c] ?? null)) })) });
const grid = (node: PMNode) => node.children.map((r) => r.children.map((c) => c.children.map((q) => q.textContent).join("|") + (c.attrs["header"] === true ? "*" : "")));
const ABC = [["a", "b", "c"], ["d", "e", "f"], ["g", "h", "i"]];

function on(rows: string[][], cursor: string, aligns?: (string | null)[]): Mounted {
  const mounted = mountBlocks([p("above", "p_above"), table(rows, aligns), p("below", "p_below")]);
  cursorIn(mounted.editor, cursor);
  return mounted;
}
/** The table, once the page service would take the page and every block has an id of its own. */
function saved({ editor, ydoc }: Mounted): string[][] | null {
  const doc = parseDoc(editor.state.doc.toJSON());
  expect(yDocToDoc(ydoc).toJSON()).toEqual(doc.toJSON());
  doc.descendants((node) => void (node.type.spec.attrs !== undefined && "id" in node.type.spec.attrs && expect(node.attrs["id"]).toMatch(/\S/)));
  expect([doc.firstChild!.textContent, doc.lastChild!.textContent]).toEqual(["above", "below"]);
  return doc.child(1).type.name === "table" ? grid(doc.child(1)) : null;
}
const here = (editor: Editor): string => editor.state.selection.$head.parent.textContent;
const where = (editor: Editor) => {
  const at = tableAtCursor(editor.state);
  return at === null ? null : [at.row, at.column];
};
const undoer = (editor: Editor) => (yUndoPluginKey.getState(editor.state) as { undoManager: Y.UndoManager }).undoManager;
const labels = (editor: Editor, line: "row" | "column") => tableActions(editor.state, line).map((a) => a.label);

describe("positive", () => {
  it.each<[TableActionId, string, string[][], [number, number]]>([
    ["row-before", "e", [["a", "b", "c"], ["", "", ""], ["d", "e", "f"], ["g", "h", "i"]], [1, 1]],
    ["row-after", "e", [["a", "b", "c"], ["d", "e", "f"], ["", "", ""], ["g", "h", "i"]], [2, 1]],
    ["row-before", "a", [["", "", ""], ...ABC], [0, 0]],
    ["row-after", "i", [...ABC, ["", "", ""]], [3, 2]],
    ["column-before", "e", [["a", "", "b", "c"], ["d", "", "e", "f"], ["g", "", "h", "i"]], [1, 1]],
    ["column-after", "f", [["a", "b", "c", ""], ["d", "e", "f", ""], ["g", "h", "i", ""]], [1, 3]],
    ["row-delete", "e", [["a", "b", "c"], ["g", "h", "i"]], [1, 1]],
    ["row-delete", "h", [["a", "b", "c"], ["d", "e", "f"]], [1, 1]],
    ["column-delete", "b", [["a", "c"], ["d", "f"], ["g", "i"]], [0, 1]],
    ["column-delete", "c", [["a", "b"], ["d", "e"], ["g", "h"]], [0, 1]],
  ])("%s at %s, and one undo takes it back", (action, cursor, after, at) => {
    const mounted = on(ABC, cursor);
    const { editor } = mounted;
    undoer(editor).stopCapturing();
    expect(runTableAction(editor, action)).toBe(true);
    expect(saved(mounted)).toEqual(after);
    expect(where(editor)).toEqual(at);
    undoer(editor).undo();
    expect(saved(mounted)).toEqual(ABC);
    undoer(editor).redo();
    expect(saved(mounted)).toEqual(after);
  });

  it("is one undo, headers and all, though the first step took longer than changes are joined within", () => {
    const mounted = on([["a*", "b"], ["c*", "d"]], "a");
    const { editor } = mounted;
    undoer(editor).stopCapturing();
    const slow = () => {
      editor.off("transaction", slow);
      undoer(editor).lastChange -= 600;
    };
    editor.on("transaction", slow);
    expect(runTableAction(editor, "column-before")).toBe(true);
    expect(saved(mounted)).toEqual([["*", "a", "b"], ["*", "c", "d"]]);
    undoer(editor).undo();
    expect(saved(mounted)).toEqual([["a*", "b"], ["c*", "d"]]);
  });

  it.each<[TableActionId, string[][]]>([
    ["row-back", [["d", "e", "f"], ["a", "b", "c"], ["g", "h", "i"]]],
    ["row-forward", [["a", "b", "c"], ["g", "h", "i"], ["d", "e", "f"]]],
    ["column-back", [["b", "a", "c"], ["e", "d", "f"], ["h", "g", "i"]]],
    ["column-forward", [["a", "c", "b"], ["d", "f", "e"], ["g", "i", "h"]]],
  ])("%s moves it and the cursor with it, and the blocks keep their ids", (action, after) => {
    const mounted = on(ABC, "e");
    const { editor } = mounted;
    const ids = () => new Map(editor.state.doc.child(1).children.flatMap((r) => r.children.map((c) => [c.textContent, c.firstChild!.attrs["id"]] as const)));
    const before = ids();
    expect(runTableAction(editor, action)).toBe(true);
    expect(saved(mounted)).toEqual(after);
    expect(here(editor)).toBe("e");
    expect(editor.state.selection.$head.parentOffset).toBe(1);
    expect(ids()).toEqual(before);
  });

  it("lists for each row and column what can be done to it", () => {
    const { editor } = on(ABC, "a");
    expect(labels(editor, "row")).toEqual(["Insert above", "Insert below", "Move down", "Use as a header", "Delete row"]);
    expect(labels(editor, "column")).toEqual(["Insert left", "Insert right", "Move right", "Use as a header", "Delete column"]);
    cursorIn(editor, "e");
    expect(labels(editor, "row")).toEqual(["Insert above", "Insert below", "Move up", "Move down", "Delete row"]);
    cursorIn(editor, "i");
    expect(labels(editor, "column")).toEqual(["Insert left", "Insert right", "Move left", "Delete column"]);
  });

  it("turns a header row and a header column on and off, each leaving the other", () => {
    const mounted = on(ABC, "a");
    const { editor } = mounted;
    runTableAction(editor, "row-header");
    expect(saved(mounted)).toEqual([["a*", "b*", "c*"], ["d", "e", "f"], ["g", "h", "i"]]);
    expect(labels(editor, "row")).toContain("Stop using as a header");
    expect(labels(editor, "column")).toContain("Use as a header");
    runTableAction(editor, "column-header");
    expect(saved(mounted)).toEqual([["a*", "b*", "c*"], ["d*", "e", "f"], ["g*", "h", "i"]]);
    runTableAction(editor, "row-header");
    expect(saved(mounted)).toEqual([["a*", "b", "c"], ["d*", "e", "f"], ["g*", "h", "i"]]);
    runTableAction(editor, "column-header");
    expect(saved(mounted)).toEqual(ABC);
    expect(here(editor)).toBe("a");
  });

  it("keeps the header at the top and the left whatever is added or moved there", () => {
    const both = [["a*", "b*"], ["c*", "d"]];
    const after = (action: TableActionId, cursor: string) => {
      const mounted = on(both, cursor);
      runTableAction(mounted.editor, action);
      return saved(mounted);
    };
    expect(after("row-before", "a")).toEqual([["*", "*"], ["a*", "b"], ["c*", "d"]]);
    expect(after("row-after", "a")).toEqual([["a*", "b*"], ["*", ""], ["c*", "d"]]);
    expect(after("row-back", "d")).toEqual([["c*", "d*"], ["a*", "b"]]);
    expect(after("column-before", "a")).toEqual([["*", "a*", "b*"], ["*", "c", "d"]]);
    expect(after("column-after", "a")).toEqual([["a*", "*", "b*"], ["c*", "", "d"]]);
    expect(after("column-forward", "a")).toEqual([["b*", "a*"], ["d*", "c"]]);
    expect(after("row-delete", "a")).toEqual([["c*", "d"]]);
  });

  it("gives a new row the alignment of its columns, and a new column that of its rows' none", () => {
    const { editor } = on(ABC, "e", ["left", null, "right"]);
    const aligns = (r: number) => editor.state.doc.child(1).child(r).children.map((c) => c.attrs["align"]);
    runTableAction(editor, "row-after");
    expect(aligns(2)).toEqual(["left", null, "right"]);
    runTableAction(editor, "column-delete");
    expect(aligns(2)).toEqual(["left", "right"]);
  });

  it("adds a row or column at the end wherever the cursor is, with the cursor in the first new cell", () => {
    const mounted = on(ABC, "below");
    const { editor } = mounted;
    const at = editor.state.doc.firstChild!.nodeSize;
    expect(growTable(editor, at, "row")).toBe(true);
    expect([where(editor), saved(mounted)]).toEqual([[3, 0], [...ABC, ["", "", ""]]]);
    expect(growTable(editor, at, "column")).toBe(true);
    expect([where(editor), saved(mounted)]).toEqual([[0, 3], [...ABC, ["", "", ""]].map((row) => [...row, ""])]);
  });
});

describe("positive, the slash menu in a cell", () => {
  const slash = (mounted: Mounted, text: string) => mounted.editor.commands.insertContent(text);

  it("lists the row's and the column's, and does the one chosen", () => {
    const mounted = on([["a", ""], ["c", "d"]], "");
    const { editor } = mounted;
    slash(mounted, "/");
    const menu = slashState(editor.state);
    expect(menu.active && menu.items.map((i) => i.label)).toEqual([
      "Insert row above", "Insert row below", "Move row down", "Use row as a header", "Delete row",
      "Insert column left", "Insert column right", "Move column left", "Delete column",
    ]);
  });

  it.each<[string, TableActionId, string[][]]>([
    ["/", "row-before", [["a", ""], ["", ""], ["c", "d"]]],
    ["/insert", "column-after", [["a", "", ""], ["c", "", "d"]]],
    ["/rem", "row-delete", [["a", ""]]],
    ["/rem", "column-delete", [[""], ["d"]]],
  ])("%s then %s", (text, action, after) => {
    const mounted = on([["a", ""], ["c", "d"]], "c");
    const { editor } = mounted;
    // A new line in a cell that has words, which goes with the choice.
    editor.commands.splitBlock();
    slash(mounted, text);
    expect(runSlashItem(editor, action)).toBe(true);
    expect(saved(mounted)).toEqual(after);
    expect(slashState(editor.state).active).toBe(false);
  });

  it("keeps the line it was typed on when it is the cell's first, and the cell's text", () => {
    const mounted = on([["|a", "b"]], "");
    slash(mounted, "/");
    expect(runSlashItem(mounted.editor, "column-forward")).toBe(true);
    expect(saved(mounted)).toEqual([["b", "a"]]);
  });
});

describe("negative", () => {
  it("does nothing outside a table, or on a page that can't be edited", () => {
    const { editor } = on(ABC, "above");
    const before = editor.state.doc;
    expect(tableActions(editor.state, "row")).toEqual([]);
    expect(tableAtCursor(editor.state)).toBeNull();
    expect(runTableAction(editor, "row-delete")).toBe(false);
    expect(growTable(editor, 0, "row")).toBe(false);
    expect(growTable(editor, 99_999, "row")).toBe(false);
    cursorIn(editor, "a");
    editor.setEditable(false);
    expect(runTableAction(editor, "row-delete")).toBe(false);
    expect(growTable(editor, before.firstChild!.nodeSize, "row")).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("refuses to move a row or column past the edge, and a header that isn't first", () => {
    const { editor } = on(ABC, "a");
    for (const action of ["row-back", "column-back"] as const) expect(runTableAction(editor, action), action).toBe(false);
    cursorIn(editor, "i");
    for (const action of ["row-forward", "column-forward", "row-header", "column-header"] as const) expect(runTableAction(editor, action), action).toBe(false);
    expect(grid(editor.state.doc.child(1))).toEqual(ABC);
  });

  it("puts no block from the slash menu in a cell, and no table change outside one", () => {
    const mounted = on([["", "b"]], "");
    const { editor } = mounted;
    editor.commands.insertContent("/h");
    for (const id of ["h1", "table", "upload", "ai", "divider"] as const) expect(runSlashItem(editor, id), id).toBe(false);
    cursorIn(editor, "above");
    editor.commands.splitBlock();
    editor.commands.insertContent("/");
    expect(slashState(editor.state)).toMatchObject({ active: true });
    expect(runSlashItem(editor, "row-delete")).toBe(false);
    expect(grid(editor.state.doc.child(2))).toEqual([["/h", "b"]]);
  });

  it("adds nothing to a table as large as one may be made, and still takes out of it", () => {
    const wide = 200;
    const mounted = on(Array.from({ length: MAX_FILLED / wide }, (_, r) => Array.from({ length: wide }, (_, c) => (r + c === 0 ? "first" : ""))), "first");
    const { editor } = mounted;
    expect(runTableAction(editor, "row-after")).toBe(false);
    expect(runTableAction(editor, "column-after")).toBe(false);
    expect(growTable(editor, tableAtCursor(editor.state)!.tablePos, "row")).toBe(false);
    expect(runTableAction(editor, "row-forward")).toBe(true);
    expect(runTableAction(editor, "row-delete")).toBe(true);
    expect(editor.state.doc.child(1).childCount).toBe(MAX_FILLED / wide - 1);
    expect(runTableAction(editor, "row-after")).toBe(true);
    // One larger still, as from an import, can be changed but not grown.
    const larger = on(Array.from({ length: 101 }, (_, r) => Array.from({ length: wide }, (_, c) => (r + c === 0 ? "only" : ""))), "only").editor;
    expect(runTableAction(larger, "column-forward")).toBe(true);
    expect(runTableAction(larger, "column-after")).toBe(false);
  }, 60_000);
});

describe("edge cases", () => {
  it("leaves an empty line where the last row or column was", () => {
    for (const [rows, action] of [[[["a", "b"]], "row-delete"], [[["a"], ["b"]], "column-delete"]] as const) {
      const mounted = on(rows as unknown as string[][], "a");
      undoer(mounted.editor).stopCapturing();
      expect(runTableAction(mounted.editor, action)).toBe(true);
      expect(saved(mounted)).toBeNull();
      expect(mounted.editor.state.doc.childCount).toBe(3);
      expect(mounted.editor.state.selection.$head.index(0)).toBe(1);
      undoer(mounted.editor).undo();
      expect(saved(mounted)).toEqual(rows);
    }
  });

  it("works on a table in a list, and where a selection runs across cells it goes by its moving end", () => {
    const { editor } = mountBlocks([{ type: "bulletList", attrs: { id: "l" }, content: [{ type: "listItem", content: [p("x", "x"), table(ABC)] }] }]);
    const of = (text: string) => {
      cursorIn(editor, text);
      return editor.state.selection.head;
    };
    const [a, h] = [of("a"), of("h")];
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, a, h)));
    expect(runTableAction(editor, "row-delete")).toBe(true);
    expect(grid(editor.state.doc.child(0).child(0).child(1))).toEqual(ABC.slice(0, 2));
  });

  it("makes the only row a header and takes that back, and a row below it an ordinary one", () => {
    const mounted = on([["a", "b"]], "a");
    runTableAction(mounted.editor, "row-header");
    expect(saved(mounted)).toEqual([["a*", "b*"]]);
    runTableAction(mounted.editor, "row-after");
    expect(saved(mounted)).toEqual([["a*", "b*"], ["", ""]]);
    runTableAction(mounted.editor, "row-delete");
    runTableAction(mounted.editor, "row-header");
    expect(saved(mounted)).toEqual([["a", "b"]]);
  });

  it("takes the headers from a table that is all headers, the row's first and then the column's", () => {
    const mounted = on([["a*", "b*"], ["c*", "d*"]], "a");
    runTableAction(mounted.editor, "row-header");
    expect(saved(mounted)).toEqual([["a*", "b"], ["c*", "d"]]);
    runTableAction(mounted.editor, "column-header");
    expect(saved(mounted)).toEqual([["a", "b"], ["c", "d"]]);
    const narrow = on([["a*"], ["b*"]], "a");
    runTableAction(narrow.editor, "row-header");
    expect(saved(narrow)).toEqual([["a"], ["b"]]);
    const columnFirst = on([["a*", "b*"], ["c*", "d*"]], "a");
    runTableAction(columnFirst.editor, "column-header");
    expect(saved(columnFirst)).toEqual([["a*", "b*"], ["c", "d"]]);
  });

  it("does nothing with the table itself selected", () => {
    const { editor } = on(ABC, "a");
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, editor.state.doc.firstChild!.nodeSize)));
    expect(runTableAction(editor, "row-delete")).toBe(false);
  });

  it("keeps the cursor where it was in a cell of several lines, and a cell with a mention or a line break whole", () => {
    const mounted = on([["a", "one|two"], ["c", "d"]], "two");
    const { editor } = mounted;
    editor.view.dispatch(editor.state.tr.insert(editor.state.selection.head, editor.schema.nodes["hardBreak"]!.create()));
    expect(runTableAction(editor, "column-back")).toBe(true);
    expect(runTableAction(editor, "row-forward")).toBe(true);
    expect(grid(editor.state.doc.child(1))).toEqual([["d", "c"], ["one|two", "a"]]);
    expect(here(editor)).toBe("two");
    expect(editor.state.selection.$head.parent.childCount).toBe(2);
  });

  it("evens out a table that someone else's change left uneven for a moment, and doesn't fall over in it", () => {
    for (const action of ["row-after", "column-after", "column-delete", "row-forward", "column-back"] as const) {
      const mounted = on(ABC, "c");
      const { editor, ydoc } = mounted;
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
      // The row with fewer cells, as when another adds a row while this page adds a column.
      ((other.getXmlFragment(BODY).get(1) as Y.XmlElement).get(1) as Y.XmlElement).delete(0, 2);
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other), "remote");
      expect(editor.state.doc.child(1).child(1).childCount).toBe(1);
      expect(runTableAction(editor, action), action).toBe(true);
      const rows = saved(mounted)!;
      expect(new Set(rows.map((r) => r.length)).size, action).toBe(1);
    }
  });

  it("lists by the table's width when its first row is the short one", () => {
    const { editor, ydoc } = on(ABC, "e");
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    ((other.getXmlFragment(BODY).get(1) as Y.XmlElement).get(0) as Y.XmlElement).delete(0, 2);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other), "remote");
    cursorIn(editor, "e");
    expect(labels(editor, "column")).toEqual(["Insert left", "Insert right", "Move left", "Move right", "Delete column"]);
  });

  it("keeps the table whole, the page saved and every word through 300 random changes", () => {
    const mounted = on(ABC, "e");
    const { editor } = mounted;
    let seed = 7;
    const random = (most: number) => (seed = (seed * 48271) % 2147483647) % most;
    const kinds = ["before", "after", "back", "forward", "header"] as const;
    for (let i = 0; i < 300; i++) {
      const cells: number[] = [];
      editor.state.doc.descendants((node, pos) => void (node.type.name === "tableCell" && cells.push(pos)));
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(cells[random(cells.length)]! + 2))));
      const line = random(2) === 0 ? "row" : "column";
      const { row, column } = tableAtCursor(editor.state)!;
      const node = editor.state.doc.child(1);
      const line_ = line === "row" ? node.child(row).children : node.children.map((r) => r.child(column));
      const empty = line_.every((c) => c.textContent === "");
      const action: TableActionId = empty && random(3) > 0 ? `${line}-delete` : `${line}-${kinds[random(kinds.length)]!}`;
      const could = tableActions(editor.state, line).some((a) => a.id === action);
      expect(runTableAction(editor, action), `${i}: ${action}`).toBe(could);
      if (i % 10 === 0) saved(mounted);
    }
    expect(saved(mounted)!.flat().join("").replaceAll("*", "").split("").sort().join("")).toBe("abcdefghi");
  });
});
