// @vitest-environment happy-dom
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { BODY, parseDoc, yDocToDoc } from "../index.ts";
import { cursorIn, mountBlocks, p, unmountAll, type Mounted } from "./setup.ts";
import { MAX_FILLED } from "./table-html.ts";
import { wholeTables } from "./tables.ts";

/** Tables stay whole however they're pasted into, deleted from or typed over (decision 0204). */
afterEach(unmountAll);

type Editor = Mounted["editor"];
let n = 0;
const cell = (text: string, header = false) => ({ type: "tableCell", attrs: { header, align: null }, content: text.split("|").map((t) => p(t, `c_${n++}`)) });
const table = (rows: string[][], header = false) => ({ type: "table", attrs: { id: `t_${n++}` }, content: rows.map((r, i) => ({ type: "tableRow", content: r.map((t) => cell(t, header && i === 0)) })) });
const ABC = [["a", "b", "c"], ["d", "e", "f"], ["g", "h", "i"]];

/** A page in short: a table is its rows, a cell its paragraphs apart by "|"; another block its name and text. */
function short(node: PMNode): unknown {
  if (node.type.name === "table") return node.children.map((r) => r.children.map((c) => c.children.map((q) => q.textContent).join("|")));
  if (node.type.name === "paragraph") return node.textContent;
  return node.inlineContent || node.isLeaf ? `${node.type.name}:${node.textContent}` : { [node.type.name]: node.children.map(short) };
}
/** The page, once the page service would take it: the same checks, on what Yjs holds. */
function page({ editor, ydoc }: Mounted): unknown[] {
  parseDoc(editor.state.doc.toJSON());
  expect(yDocToDoc(ydoc).toJSON()).toEqual(parseDoc(editor.state.doc.toJSON()).toJSON());
  return editor.state.doc.children.map(short);
}
const at = (editor: Editor, text: string, end = false): number => {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found === -1 && node.isText && node.text === text) found = pos + (end ? text.length : 0);
  });
  if (found === -1) throw new Error(`no text ${text}`);
  return found;
};
const select = (editor: Editor, from: string, to: string) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at(editor, from), at(editor, to, true))));
const copied = (editor: Editor): string => editor.view.serializeForClipboard(editor.state.selection.content()).dom.innerHTML;
const press = (editor: Editor, key: string) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  editor.view.someProp("handleKeyDown", (f) => f(editor.view, event));
};
const pasted = (html: string): unknown[] => {
  const on = mountBlocks([p("", "b_start")]);
  cursorIn(on.editor, "");
  on.editor.view.pasteHTML(html);
  return page(on);
};
/** The table around a place: where it starts, its cells' text in order, and which cell the place is in. */
const tableOf = (editor: Editor, pos: number) => {
  const $pos = editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size));
  for (let d = $pos.depth; d > 0; d--) {
    if ($pos.node(d).type.name !== "table") continue;
    const table = $pos.node(d);
    return { start: $pos.before(d), texts: table.children.flatMap((r) => r.children.map((c) => c.textContent)), cell: $pos.index(d) * table.firstChild!.childCount + $pos.index(d + 1) };
  }
  return null;
};
const undo = (editor: Editor) => (yUndoPluginKey.getState(editor.state) as { undoManager: { undo(): void; stopCapturing(): void } }).undoManager;

describe("positive", () => {
  it.each<[string, string, unknown[]]>([
    ["a cell across two columns", "<table><tr><td colspan=2>Title</td></tr><tr><td>a</td><td>b</td></tr></table>", [[["Title", ""], ["a", "b"]]]],
    ["a cell across two rows", "<table><tr><td rowspan=2>a</td><td>b</td></tr><tr><td>c</td></tr></table>", [[["a", "b"], ["", "c"]]]],
    ["a cell across both, in the middle", "<table><tr><td>a</td><td colspan=2 rowspan=2>m</td><td>b</td></tr><tr><td>c</td><td>d</td></tr><tr><td>e</td><td>f</td><td>g</td><td>h</td></tr></table>", [[["a", "m", "", "b"], ["c", "", "", "d"], ["e", "f", "g", "h"]]]],
    ["short rows", "<table><tr><td>a</td></tr><tr><td>b</td><td>c</td></tr></table>", [[["a", ""], ["b", "c"]]]],
    ["a list in a cell", "<table><tr><td>a</td><td><ul><li>one</li><li>two<ul><li>deep</li></ul></li></ul></td></tr><tr><td>b</td><td>c</td></tr></table>", [[["a", "one|two|deep"], ["b", "c"]]]],
    ["a heading, a line across and code in cells", "<table><tr><td><h2>H</h2>x</td><td>1<hr>2</td><td><pre>p\n\nq</pre></td></tr></table>", [[["H|x", "1|2", "p|q"]]]],
    ["a picture in a cell, which goes below the table", '<table><tr><td>a<figure data-type="image" data-attachment="a_1"></figure></td><td>b</td></tr></table><p>after</p>', [[["a", "b"]], "image:", "after"]],
    ["a link to a page and a link card in cells", '<table><tr><td><div data-type="page-link" data-page="p_1"></div></td><td><div data-type="link-card" data-url="https://example.test/" data-title="Site"></div></td></tr></table>', [[["", "Site"]]]],
    ["a caption, which goes above", "<table><caption>Costs</caption><thead><tr><th>h</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>", ["Costs", [["h"], ["1"]]]],
    ["tables laid out in a table", "<table><tr><td>Hello</td><td><table><tr><td>1</td><td>2</td></tr></table></td></tr><tr><td><table><tr><td>3</td></tr></table></td></tr></table>", ["Hello", [["1", "2"]], [["3"]]]],
  ])("pastes %s", (_what, html, blocks) => {
    expect(pasted(html)).toEqual(blocks);
  });

  it("keeps bold, links and mentions in the text it takes out of a list in a cell, and links a page and a card", () => {
    const on = mountBlocks([p("", "b_start")]);
    cursorIn(on.editor, "");
    on.editor.view.pasteHTML('<table><tr><td><ul><li><b>bold</b> <a href="https://example.test/">link</a> <span data-type="mention" data-kind="user" data-target="u_1"></span></li></ul></td><td><div data-type="page-link" data-page="p_1"></div><div data-type="link-card" data-url="https://example.test/x"></div></td></tr></table>');
    page(on);
    const html = copied((on.editor.view.dispatch(on.editor.state.tr.setSelection(new AllSelection(on.editor.state.doc))), on.editor));
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toMatch(/<a href="https:\/\/example\.test\/"[^>]*>link<\/a>/);
    expect(html).toContain('data-kind="user" data-target="u_1"');
    expect(html).toContain('data-kind="page" data-target="p_1"');
    expect(html).toMatch(/<a href="https:\/\/example\.test\/x"[^>]*>https:\/\/example\.test\/x<\/a>/);
  });

  it.each([
    ["b", "d", [["a", "", ""], ["", "e", "f"], ["g", "h", "i"]]],
    ["a", "b", [["", "", "c"], ["d", "e", "f"], ["g", "h", "i"]]],
    ["a", "i", [["", "", ""], ["", "", ""], ["", "", ""]]],
    ["c", "g", [["a", "b", ""], ["", "", ""], ["", "h", "i"]]],
  ])("empties the cells from %s to %s on Delete, and keeps them, with the cursor in the first", (from, to, rows) => {
    const on = mountBlocks([p("top", "b_1"), table(ABC), p("end", "b_2")]);
    select(on.editor, from, to);
    const first = on.editor.state.selection.from;
    on.editor.view.dispatch(on.editor.state.tr.deleteSelection());
    expect(page(on)).toEqual(["top", rows, "end"]);
    expect(on.editor.state.selection.head).toBe(first);
    undo(on.editor).undo();
    expect(page(on)).toEqual(["top", ABC, "end"]);
  });

  it("writes what is typed over cells in the first of them, and goes on typing there", () => {
    const on = mountBlocks([table([["one", "two"], ["three", "four"]]), p("end", "b_2")]);
    const { editor } = on;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at(editor, "one") + 1, at(editor, "three") + 2)));
    editor.view.dispatch(editor.state.tr.insertText("x"));
    editor.view.dispatch(editor.state.tr.insertText("y"));
    expect(page(on)).toEqual([[["oxy", ""], ["ree", "four"]], "end"]);
  });

  it("copies part of a table as whole rows, and cells of one row as just those", () => {
    const { editor } = mountBlocks([p("top", "b_1"), table(ABC), p("end", "b_2")]);
    select(editor, "b", "d");
    expect(pasted(copied(editor))).toEqual([[["", "b", "c"], ["d", "", ""]]]);
    select(editor, "b", "c");
    expect(pasted(copied(editor))).toEqual([[["b", "c"]]]);
    select(editor, "top", "b");
    expect(pasted(copied(editor))).toEqual(["top", [["a", "b", ""]]]);
    select(editor, "f", "end");
    expect(pasted(copied(editor))).toEqual([[["", "", "f"], ["g", "h", "i"]], "end"]);
  });

  it("fills a table's cells from the cursor's on, adding the rows and columns that are missing", () => {
    const on = mountBlocks([table(ABC, true), p("end", "b_2")]);
    cursorIn(on.editor, "f");
    on.editor.view.pasteHTML("<table><tr><td>1</td><td>2</td></tr><tr><td></td><td>4</td></tr><tr><td>5</td><td>6</td></tr></table>");
    expect(page(on)).toEqual([[["a", "b", "c", ""], ["d", "e", "1", "2"], ["g", "h", "i", "4"], ["", "", "5", "6"]], "end"]);
    expect(on.editor.state.doc.firstChild!.children.map((r) => r.children.map((c) => c.attrs["header"]))).toEqual([[true, true, true, true], ...Array.from({ length: 3 }, () => [false, false, false, false])]);
    on.editor.view.dispatch(on.editor.state.tr.insertText("!"));
    expect(page(on)[0]).toContainEqual(["", "", "5", "6!"]);
  });

  it("pastes a list in a cell as lines, and a picture below the table", () => {
    const on = mountBlocks([table([["a", "b"]]), p("end", "b_2")]);
    cursorIn(on.editor, "a");
    on.editor.view.pasteHTML('<ul><li>1</li><li>2</li></ul><figure data-type="image" data-attachment="a_1"></figure>');
    expect(page(on)).toEqual([[["a1|2", "b"]], "image:", "end"]);
  });

  it("empties selected rows on Delete, removes them on the next, and the table with its last row", () => {
    const on = mountBlocks([p("top", "b_1"), table([["a", "b"], ["x", "y|y2"], ["z", ""], ["c", "d"]]), p("end", "b_2")]);
    const { editor } = on;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at(editor, "x"), at(editor, "c") - 6)));
    press(editor, "Delete");
    expect(page(on)).toEqual(["top", [["a", "b"], ["", ""], ["", ""], ["c", "d"]], "end"]);
    press(editor, "Delete");
    expect(page(on)).toEqual(["top", [["a", "b"], ["c", "d"]], "end"]);
    editor.view.dispatch(editor.state.tr.insertText("!"));
    expect(page(on)).toEqual(["top", [["a", "b"], ["!c", "d"]], "end"]);
    select(editor, "a", "d");
    press(editor, "Backspace");
    expect(page(on)).toEqual(["top", [["", ""], ["", ""]], "end"]);
    press(editor, "Backspace");
    expect(page(on)).toEqual(["top", "", "end"]);
  });

  it("removes the last rows, leaving the cursor in the one above", () => {
    const on = mountBlocks([table([["a", "b"], ["", ""]]), p("end", "b_2")]);
    const { editor } = on;
    const to = editor.state.doc.firstChild!.nodeSize - 4;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, to - 4, to)));
    press(editor, "Delete");
    editor.view.dispatch(editor.state.tr.insertText("!"));
    expect(page(on)).toEqual([[["a", "b!"]], "end"]);
  });
});

/** Selects, cuts, and pastes where the cursor is left. */
const cutAndBack = (editor: Editor, from: string, to: string) => {
  select(editor, from, to);
  const html = copied(editor);
  editor.view.dispatch(editor.state.tr.deleteSelection());
  editor.view.pasteHTML(html);
};
/** Drops what is selected at a place, as the mouse does. */
const dropAt = (editor: Editor, pos: number, moved = true) => {
  const { view } = editor;
  const { slice } = view.serializeForClipboard(editor.state.selection.content());
  view.dragging = { slice, move: moved };
  view.posAtCoords = () => ({ pos, inside: -1 });
  const event = { clientX: 0, clientY: 0, dataTransfer: null } as unknown as DragEvent;
  const done = view.someProp("handleDrop", (f) => f(view, event, slice, moved)) === true;
  view.dragging = null;
  return done;
};

describe("positive", () => {
  it.each([["b", "d"], ["e", "i"], ["a", "f"], ["b", "c"], ["c", "g"], ["a", "i"]])("puts cells %s to %s back where they were when cut and pasted at once, and over themselves", (from, to) => {
    const on = mountBlocks([p("top", "b_1"), table(ABC), p("end", "b_2")]);
    cutAndBack(on.editor, from, to);
    expect(page(on)).toEqual(["top", ABC, "end"]);
    select(on.editor, from, to);
    on.editor.view.pasteHTML(copied(on.editor));
    expect(page(on)).toEqual(["top", ABC, "end"]);
  });

  it("fills a table from cells copied out of one in a list", () => {
    const list = { type: "bulletList", attrs: { id: "l_1" }, content: [{ type: "listItem", attrs: { id: "l_2" }, content: [p("", "l_3"), table([["p", "q"], ["r", "s"]])] }] };
    const on = mountBlocks([list, table(ABC), p("end", "b_2")]);
    select(on.editor, "q", "s");
    const html = copied(on.editor);
    cursorIn(on.editor, "b");
    on.editor.view.pasteHTML(html);
    expect(page(on).slice(1)).toEqual([[["a", "q", "c"], ["r", "s", "f"], ["g", "h", "i"]], "end"]);
  });

  it("drops what is dragged into a cell as if it was pasted there, and takes it from where it was", () => {
    const item = (text: string) => ({ type: "listItem", attrs: { id: `l_${n++}` }, content: [p(text, `l_${n++}`)] });
    const on = mountBlocks([{ type: "bulletList", attrs: { id: "l_0" }, content: [item("i1"), item("i2"), item("i3")] }, table(ABC), p("end", "b_2")]);
    select(on.editor, "i1", "i2");
    expect(dropAt(on.editor, at(on.editor, "e", true))).toBe(true);
    expect(page(on).slice(1)).toEqual([[["a", "b", "c"], ["d", "ei1|i2", "f"], ["g", "h", "i"]], "end"]);
    expect(JSON.stringify(page(on)[0])).not.toMatch(/i1|i2/);
    select(on.editor, "b", "d");
    expect(dropAt(on.editor, at(on.editor, "h"))).toBe(true);
    expect(page(on).slice(1)).toEqual([[["a", "", ""], ["", "ei1|i2", "f"], ["g", "b", "c"], ["d", "", ""]], "end"]);
    // Just past the last line of a cell: still in that cell.
    select(on.editor, "b", "c");
    expect(dropAt(on.editor, at(on.editor, "a", true) + 1, false)).toBe(true);
    expect(page(on)[1]).toEqual([["b", "c", ""], ["", "ei1|i2", "f"], ["g", "b", "c"], ["d", "", ""]]);
  });
});

describe("negative", () => {
  it("leaves rows with something else beside them to ProseMirror", () => {
    const { editor } = mountBlocks([table(ABC), p("end", "b_2")]);
    const mixed = new Slice(Fragment.from([editor.state.doc.firstChild!.firstChild!, editor.state.doc.lastChild!]), 0, 0);
    expect(wholeTables(mixed)).toBe(mixed);
  });

  it("leaves a drop outside tables, or of plain words, to the editor", () => {
    const { editor } = mountBlocks([p("top", "b_1"), table(ABC), p("end", "b_2")]);
    select(editor, "a", "b");
    expect(dropAt(editor, at(editor, "end"))).toBe(false);
    select(editor, "top", "top");
    expect(dropAt(editor, at(editor, "e"))).toBe(false);
    expect(short(editor.state.doc.child(1))).toEqual(ABC);
  });


  it.each(["<table></table>", "<table><caption></caption></table>", "<table><tr></tr></table>", "<table><colgroup><col></colgroup></table>"])("leaves out a table without cells: %s", (html) => {
    expect(pasted(`${html}<p>after</p>`).flat()).toEqual(["after"]);
  });

  it.each(["0", "-2", "two", "1.5", "", "99999999999"])("takes a span of %j as a browser would, or as one", (span) => {
    expect(pasted(`<table><tr><td colspan="${span}" rowspan="${span}">a</td></tr><tr><td>b</td></tr></table>`)).toHaveLength(1);
  });

  it("doesn't remove rows with something in them, or only part of a row", () => {
    const on = mountBlocks([table([["", "x"], ["", ""]]), p("end", "b_2")]);
    const { editor } = on;
    const all = TextSelection.create(editor.state.doc, 4, editor.state.doc.firstChild!.nodeSize - 4);
    editor.view.dispatch(editor.state.tr.setSelection(all));
    press(editor, "a");
    press(editor, "Delete");
    // ProseMirror's own Delete empties them: the rows are still there.
    expect((page(on)[0] as unknown[]).length).toBe(2);
    cursorIn(editor, "end");
    press(editor, "Delete");
    expect((page(on)[0] as unknown[]).length).toBe(2);
  });

  it.each([[0, 2], [1, 3]])("only empties when empty rows are selected in part, from cell %i to %i", (from, to) => {
    const on = mountBlocks([table([["", ""], ["", ""]]), p("end", "b_2")]);
    const { editor } = on;
    const cells: number[] = [];
    editor.state.doc.descendants((node, pos) => void (node.type.name === "tableCell" && cells.push(pos + 2)));
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, cells[from]!, cells[to]!)));
    press(editor, "Delete");
    expect(page(on)).toEqual([[["", ""], ["", ""]], "end"]);
  });

  it("leaves an uneven table alone when it comes from someone else, or the page can't be edited", () => {
    const { editor, ydoc } = mountBlocks([table(ABC), p("end", "b_2")]);
    const row = (ydoc.getXmlFragment(BODY).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    ydoc.transact(() => row.delete(2, 1), "remote");
    expect(short(editor.state.doc.firstChild!)).toEqual([["a", "b"], ABC[1], ABC[2]]);
    const still = mountBlocks([table(ABC), p("end", "b_2")], { editable: false }).editor;
    still.view.dispatch(still.state.tr.delete(2, 7));
    expect(short(still.state.doc.firstChild!)).toEqual([["b", "c"], ABC[1], ABC[2]]);
  });

  it("changes nothing on a page that can't be edited", () => {
    const on = mountBlocks([table([["", ""], ["", ""]]), p("end", "b_2")], { editable: false });
    const { editor } = on;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4, editor.state.doc.firstChild!.nodeSize - 4)));
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    expect(page(on)).toEqual([[["", ""], ["", ""]], "end"]);
  });
});

describe("edge cases", () => {
  it("keeps the cells after a deletion from above the table in their columns", () => {
    const on = mountBlocks([p("top", "b_1"), table(ABC), p("end", "b_2")]);
    select(on.editor, "top", "e");
    on.editor.view.dispatch(on.editor.state.tr.deleteSelection());
    expect(page(on)).toEqual([[["", "", "f"], ["g", "h", "i"]], "end"]);
  });

  it("takes blanks as spreadsheets and word processors write them for empty cells", () => {
    const on = mountBlocks([table([["a", "b"]]), p("end", "b_2")]);
    cursorIn(on.editor, "a");
    on.editor.view.pasteHTML("<table><tr><td>&nbsp;</td><td><p>&nbsp;</p></td><td>3</td></tr></table><p>&nbsp;</p>");
    expect(page(on)).toEqual([[["a", "b", "3"]], "end"]);
  });

  it("keeps a callout in a cell as its words, and several files in order below", () => {
    expect(pasted("<table><tr><td>a</td><td>x<aside>note</aside></td><td>c</td></tr></table>")).toEqual([[["a", "x|note", "c"]]]);
    const on = mountBlocks([p("", "b_start")]);
    cursorIn(on.editor, "");
    const image = (id: string) => `<figure data-type="image" data-attachment="${id}"></figure>`;
    on.editor.view.pasteHTML(`<table><tr><td>${image("a_1")}${image("a_2")}</td><td>${image("a_3")}</td></tr></table>`);
    expect(on.editor.state.doc.children.map((b) => b.attrs["attachmentId"])).toEqual([undefined, "a_1", "a_2", "a_3"]);
  });

  it("keeps a table of values that has a small table in one cell, which goes below", () => {
    expect(pasted("<table><tr><td>N</td><td>V</td></tr><tr><td>a</td><td>1<table><tr><td rowspan=2>x</td><td>y</td></tr><tr><td>z</td></tr></table></td></tr></table>")).toEqual([[["N", "V"], ["a", "1"]], [["x", "y"], ["", "z"]]]);
    expect(pasted("<table><caption>Cap</caption><tr><td><table><tr><td>1</td></tr></table></td></tr></table>")).toEqual(["Cap", [["1"]]]);
  });

  it("reads rows copied from another editor of this kind, with merged cells, lists and pictures in them", () => {
    const rows = (inner: string) => `<table data-pm-slice="1 1 -2 []"><tbody>${inner}</tbody></table>`;
    expect(pasted(rows("<tr><td><p>1</p></td><td><ul><li><p>3</p></li></ul></td></tr>"))).toEqual([[["1", "3"]]]);
    expect(pasted(rows("<tr><td colspan=2><p>T</p></td><td><p>R</p></td></tr><tr><td><p>1</p></td><td><p>2</p></td><td><p>3</p></td></tr>"))).toEqual([[["T", "", "R"], ["1", "2", "3"]]]);
    expect(pasted(rows('<tr><td><p>1</p><figure data-type="image" data-attachment="a_1"></figure></td><td><p>2</p></td></tr>'))).toEqual([[["1", "2"]], "image:"]);
    expect(pasted("<tr><td>1</td><td>2</td></tr>")).toEqual([[["1", "2"]]]);
  });

  it("writes rows copied from another editor as lines too when filling them would make them enormous", () => {
    const blocks = pasted(`<table data-pm-slice="1 1 -2 []"><tbody><tr>${"<td>x</td>".repeat(400)}</tr>${"<tr><td><p>y</p><p>z</p></td></tr>".repeat(400)}</tbody></table>`);
    expect(blocks).toHaveLength(401);
    expect(blocks[1]).toBe("y z");
  });

  it("stops counting covered cells once there are too many", () => {
    const blocks = pasted(`<table>${`<tr>${'<td rowspan="1000">x</td>'.repeat(20)}</tr>`.repeat(300)}</table>`);
    expect(blocks).toHaveLength(300);
  }, 20_000);

  it("leaves the cursor in the first cell on Enter across cells, which it empties", () => {
    for (const [to, left] of [["d2", ""], ["d", "|d2"]] as const) {
      const on = mountBlocks([table([["a", "b"], ["c", "d|d2"]]), p("end", "b_2")]);
      select(on.editor, "b", to);
      press(on.editor, "Enter");
      on.editor.view.dispatch(on.editor.state.tr.insertText("!"));
      expect(page(on)).toEqual([[["a", "!"], ["", left]], "end"]);
    }
  });

  it("leaves out columns no cell starts in, so a cell said to be 1,000 wide is as wide as the table", () => {
    expect(pasted("<table><tr><td colspan=1000>a</td></tr><tr><td>b</td><td>c</td></tr></table>")).toEqual([[["a", ""], ["b", "c"]]]);
    expect(pasted("<table><tr><td colspan=3>a</td><td colspan=3>b</td></tr></table>")).toEqual([[["a", "b"]]]);
  });

  it("writes a table as lines when filling its gaps would make it enormous", () => {
    const wide = `<tr>${"<td>x</td>".repeat(400)}</tr>`;
    const long = "<tr><td>y</td></tr>".repeat(Math.ceil(MAX_FILLED / 400));
    const blocks = pasted(`<table>${wide}${long}</table>`);
    expect(blocks).toHaveLength(1 + Math.ceil(MAX_FILLED / 400));
    expect(blocks[1]).toBe("y");
  }, 20_000);

  it("doesn't fill a wide table from a long one when that would make it enormous", () => {
    const on = mountBlocks([table([Array.from({ length: 400 }, (_, i) => `w${i}`)]), p("end", "b_2")]);
    cursorIn(on.editor, "w0");
    on.editor.view.pasteHTML(`<table>${"<tr><td>y</td></tr>".repeat(Math.ceil(MAX_FILLED / 400) + 1)}</table>`);
    const blocks = page(on);
    expect((blocks[0] as unknown[]).length).toBeLessThan(MAX_FILLED / 400);
    expect(JSON.stringify(blocks).match(/"y"|y/g)!.length).toBeGreaterThan(MAX_FILLED / 400);
  }, 20_000);

  it("keeps runs of spaces in cells copied from a page", () => {
    const { editor } = mountBlocks([table([["a   b", "c"]]), p("x", "b_2")]);
    editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    expect(pasted(copied(editor))[0]).toEqual([["a   b", "c"]]);
  });

  it("keeps runs of spaces in a list in a cell, copied from another editor of this kind", () => {
    expect(pasted('<table data-pm-slice="0 0 []"><tbody><tr><td><ul><li><p>a   b</p></li></ul></td></tr></tbody></table>')).toEqual([[["a   b"]]]);
  });

  it("makes part of a table whole when it was copied as it was, by an older version of the app", () => {
    const html = '<table data-pm-slice="3 3 []"><tbody><tr><td><p>b</p></td><td><p>c</p></td></tr><tr><td><p>d</p></td></tr></tbody></table>';
    expect(pasted(html)).toEqual([[["b", "c"], ["d", ""]]]);
    const on = mountBlocks([table([["x", "y"]]), p("end", "b_2")]);
    cursorIn(on.editor, "x");
    on.editor.view.pasteHTML(html);
    expect(page(on)).toEqual([[["b", "c"], ["d", ""]], "end"]);
  });

  it("empties a cell that is taken out whole, and keeps its place", () => {
    const on = mountBlocks([table(ABC), p("end", "b_2")]);
    on.editor.view.dispatch(on.editor.state.tr.delete(2, 7));
    expect(page(on)).toEqual([[["", "b", "c"], ABC[1], ABC[2]], "end"]);
  });

  it("pastes words copied from one cell as words, in a cell and outside", () => {
    const on = mountBlocks([table([["one|two", "x"]]), p("end", "b_2")]);
    select(on.editor, "one", "two");
    const html = copied(on.editor);
    cursorIn(on.editor, "x");
    on.editor.view.pasteHTML(html);
    expect(page(on)).toEqual([[["one|two", "xone|two"]], "end"]);
    expect(pasted(html)).toEqual(["one", "two"]);
  });

  it("deletes from above a table to inside it, and from inside to below, and the rest stays a table", () => {
    for (const [from, to] of [["top", "e"], ["e", "end"]] as const) {
      const on = mountBlocks([p("top", "b_1"), table(ABC), p("end", "b_2")]);
      select(on.editor, from, to);
      on.editor.view.dispatch(on.editor.state.tr.deleteSelection());
      const left = JSON.stringify(page(on));
      for (const t of from === "top" ? ["f", "g", "h", "i", "end"] : ["top", "a", "b", "c", "d"]) expect(left).toContain(`"${t}"`);
    }
  });

  it("deletes on Enter from a heading at the top into a table, where a line can't be split", () => {
    const on = mountBlocks([{ type: "heading", attrs: { id: "h_1", level: 1 }, content: [{ type: "text", text: "H" }] }, table(ABC), p("end", "b_2")]);
    on.editor.view.dispatch(on.editor.state.tr.setSelection(TextSelection.create(on.editor.state.doc, 1, at(on.editor, "i"))));
    press(on.editor, "Enter");
    const left = JSON.stringify(page(on));
    expect(left).toMatch(/i"/);
    expect(left).not.toMatch(/"[Ha-h]"/);
  });

  it("holds through hundreds of random selections, deletions, pastes and undos, and loses only what was selected", () => {
    let seed = 7;
    const random = (max: number) => ((seed = (seed * 48_271) % 2_147_483_647), seed % max);
    const clips = ["<p>P</p>", "<ul><li>L</li><li>M</li></ul>", "<table><tr><td colspan=2>S</td></tr><tr><td>T</td><td>U</td></tr></table>", '<p>Q</p><figure data-type="image" data-attachment="a_1"></figure>', "<h2>H</h2>", "<table><tr><td>V</td></tr></table>", "<p>1</p><table><tr><td>W</td><td>X</td></tr></table><p>2</p>"];
    for (let round = 0; round < 60; round++) {
      const list = { type: "bulletList", attrs: { id: "l_1" }, content: [{ type: "listItem", attrs: { id: "l_2" }, content: [p("item", "l_3"), table([["p", "q"], ["r", "s"]])] }] };
      const on = mountBlocks([p("top", "b_1"), table(ABC), p("mid", "b_2"), list, table([["j", "k"]]), p("end", "b_3")]);
      const { editor } = on;
      const done: string[] = [];
      for (let step = 0; step < 6; step++) {
        const size = editor.state.doc.content.size;
        const [x, y] = [random(size), random(size)].map((pos) => TextSelection.near(editor.state.doc.resolve(pos)).head) as [number, number];
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.between(editor.state.doc.resolve(Math.min(x, y)), editor.state.doc.resolve(Math.max(x, y)))));
        const { from, to } = editor.state.selection;
        const before = editor.state.doc.textBetween(0, from) + "~" + editor.state.doc.textBetween(to, size);
        const what = random(7);
        done.push(`${what}@${from}-${to}`);
        const html = copied(editor);
        const grid = tableOf(editor, from);
        const same = grid !== null && grid.start === tableOf(editor, to)?.start ? grid : null;
        const range = same && [same.cell, tableOf(editor, to)!.cell];
        // Backspace on rows that are empty already removes them.
        const empty = range !== null && same!.texts.slice(range[0], range[1]! + 1).every((text) => text.trim() === "");
        if (what === 0) editor.view.dispatch(editor.state.tr.deleteSelection());
        else if (what === 1) editor.view.dispatch(editor.state.tr.insertText("~"));
        else if (what === 2) press(editor, "Backspace");
        else if (what === 3) editor.view.pasteHTML(clips[random(clips.length)]!);
        else if (what === 4) press(editor, "Enter");
        else if (what === 5) {
          // As a drop of what was selected somewhere else on the page does.
          const slice = editor.view.serializeForClipboard(editor.state.selection.content()).slice;
          const tr = editor.state.tr.deleteSelection();
          const to = tr.mapping.map(random(size));
          editor.view.dispatch(tr.replaceRange(to, to, slice));
        } else editor.view.pasteHTML(html);
        if (what < 2) expect(editor.state.doc.textContent.replaceAll("~", ""), done.join(" ")).toBe(before.replaceAll("~", ""));
        // What wasn't selected is in the row and column it was in.
        if (what < 3 && !empty && range && range[0] !== range[1]) {
          const now = tableOf(editor, same!.start + 3);
          if (now !== null) same!.texts.forEach((text, i) => (i < range[0]! || i > range[1]!) && expect(now.texts[i], done.join(" ")).toBe(text));
        }
        expect(() => page(on), done.join(" ")).not.toThrow();
      }
      undo(editor).undo();
      expect(() => page(on), `undo after ${done.join(" ")}`).not.toThrow();
      unmountAll();
    }
  }, 30_000);
});
