// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { editingExtensions, mountEditor } from "@workspace/editor/tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TableControls } from "./TableControls.tsx";

/** The buttons at a page table's edges (decision 0205). Where they're drawn is checked in real browsers (table-buttons.spec.ts). */
type Editor = ReturnType<typeof mountEditor>;
const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

let n = 0;
const p = (text: string) => ({ type: "paragraph", attrs: { id: `p_${n++}` }, content: text === "" ? [] : [{ type: "text", text }] });
const table = (rows: string[][]) => ({ type: "table", attrs: { id: `t_${n++}` }, content: rows.map((row) => ({ type: "tableRow", content: row.map((text) => ({ type: "tableCell", attrs: { header: false, align: null }, content: [p(text)] })) })) });
const GRID = [["a", "b"], ["c", "d"]];

function setup(content: object[] = [p("above"), table(GRID), p("below"), table([["x"]])]) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content }), extensions: editingExtensions() });
  editors.push(editor);
  const view = render(<TableControls editor={editor} />);
  return { editor, view };
}
/** Puts the cursor after a cell's or paragraph's text, and the keyboard in the page. */
function caret(editor: Editor, text: string): void {
  let at = -1;
  editor.state.doc.descendants((node, pos) => void (node.isText && node.text === text && (at = pos + text.length)));
  act(() => {
    editor.view.dom.focus();
    fireEvent.focusIn(editor.view.dom);
    editor.commands.setTextSelection(at);
  });
}
const grids = (editor: Editor) => editor.state.doc.children.filter((node) => node.type.name === "table").map((t) => t.children.map((r) => r.children.map((c) => c.textContent)));
const buttons = () => screen.queryAllByRole("button").map((b) => b.getAttribute("aria-label"));
const press = (name: string) => act(() => fireEvent.click(screen.getByRole("button", { name })));
const choose = (name: string, item: string) => {
  press(name);
  act(() => fireEvent.click(screen.getByRole("menuitem", { name: item })));
};
const cellDom = (editor: Editor, text: string) => [...editor.view.dom.querySelectorAll("td")].find((td) => td.textContent === text)!;
const move = (target: Element, pointerType = "mouse") => act(() => fireEvent.pointerMove(target, { pointerType, clientX: 500, clientY: 500 }));
const ALL = ["Row 2", "Column 1", "Add a column", "Add a row"];

describe("positive", () => {
  it("has a button for the cursor's row and column, and they follow it", () => {
    const { editor } = setup();
    caret(editor, "c");
    expect(buttons()).toEqual(ALL);
    caret(editor, "b");
    expect(buttons()).toEqual(["Row 1", "Column 2", "Add a column", "Add a row"]);
    caret(editor, "x");
    expect(buttons().slice(0, 2)).toEqual(["Row 1", "Column 1"]);
  });

  it("does what is chosen in a menu, and gives the keyboard back to the page", () => {
    const { editor } = setup();
    caret(editor, "c");
    press("Row 2");
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Insert above", "Insert below", "Move up", "Delete row"]);
    act(() => fireEvent.click(screen.getByRole("menuitem", { name: "Insert above" })));
    expect(grids(editor)[0]).toEqual([["a", "b"], ["", ""], ["c", "d"]]);
    expect(document.activeElement).toBe(editor.view.dom);
    expect(buttons()).toEqual(ALL);
    choose("Column 1", "Delete column");
    expect(grids(editor)[0]).toEqual([["b"], [""], ["d"]]);
  });

  it("adds a row and a column at the end", () => {
    const { editor } = setup();
    caret(editor, "a");
    press("Add a row");
    press("Add a column");
    expect(grids(editor)).toEqual([[["a", "b", ""], ["c", "d", ""], ["", "", ""]], [["x"]]]);
  });

  it("shows the plus buttons of the table under the mouse, and adds to that one", () => {
    const { editor } = setup();
    move(cellDom(editor, "x"));
    expect(buttons()).toEqual(["Add a column", "Add a row"]);
    press("Add a column");
    expect(grids(editor)).toEqual([GRID, [["x", ""]]]);
    move(editor.view.dom.firstElementChild!);
    caret(editor, "above");
    expect(buttons()).toEqual([]);
  });
});

describe("negative", () => {
  it("has none on a page that can't be edited, and they go when editing ends", () => {
    const { editor } = setup();
    caret(editor, "c");
    expect(buttons()).toEqual(ALL);
    act(() => editor.setEditable(false));
    expect(buttons()).toEqual([]);
    move(cellDom(editor, "x"));
    expect(buttons()).toEqual([]);
  });

  it("has none before the page has the keyboard, outside a table, or once something else is pressed or has it", () => {
    const { editor } = setup([table(GRID), p("below")]);
    const field = document.createElement("input");
    document.body.append(field);
    expect(buttons()).toEqual([]);
    caret(editor, "below");
    expect(buttons()).toEqual([]);
    caret(editor, "c");
    // As a browser does it: the press, and then the page loses the keyboard.
    act(() => void (fireEvent.pointerDown(document.body), editor.view.dom.blur()));
    expect(buttons()).toEqual([]);
    caret(editor, "c");
    act(() => fireEvent.focusIn(field));
    expect(buttons()).toEqual([]);
  });

  it("takes a finger for no mouse over the table, and keeps the page's keyboard when a plus is pressed", () => {
    const { editor } = setup();
    move(cellDom(editor, "x"), "touch");
    expect(buttons()).toEqual([]);
    caret(editor, "a");
    expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Add a row" }))).toBe(false);
  });
});

describe("edge cases", () => {
  it("stays while its own buttons and menu are pressed, have the keyboard or are under the mouse", () => {
    const { editor } = setup();
    caret(editor, "c");
    const row = screen.getByRole("button", { name: "Row 2" });
    act(() => void (fireEvent.pointerDown(row), fireEvent.focusIn(row)));
    press("Row 2");
    const item = screen.getByRole("menuitem", { name: "Move up" });
    act(() => void (fireEvent.pointerDown(item), fireEvent.focusIn(item)));
    move(item);
    expect(buttons()).toEqual(expect.arrayContaining(ALL));
    act(() => fireEvent.click(item));
    expect(grids(editor)[0]).toEqual([["c", "d"], ["a", "b"]]);
    expect(buttons()).toEqual(["Row 1", ...ALL.slice(1)]);
  });

  it("stays after a press that leaves the page the keyboard, as on a toolbar or in the slash menu, and comes back with a press in a cell", () => {
    const { editor } = setup();
    caret(editor, "c");
    act(() => fireEvent.pointerDown(document.body));
    expect(buttons()).toEqual(ALL);
    act(() => editor.view.dom.blur());
    expect(buttons()).toEqual([]);
    act(() => fireEvent.pointerDown(cellDom(editor, "c")));
    expect(buttons()).toEqual(ALL);
    // The keyboard leaving because one of the buttons was pressed (Safari gives a button none).
    act(() => void (fireEvent.pointerDown(screen.getByRole("button", { name: "Row 2" })), editor.view.dom.blur()));
    expect(buttons()).toEqual(ALL);
    act(() => fireEvent.pointerDown(document.body));
    expect(buttons()).toEqual([]);
  });

  it("stays when a phone's keyboard is closed, though a toolbar was pressed some time before", () => {
    const { editor } = setup();
    caret(editor, "c");
    act(() => fireEvent.pointerDown(document.body));
    act(() => void editor.commands.insertContent("typed"));
    act(() => editor.view.dom.blur());
    expect(buttons()).toEqual(ALL);
  });

  it("goes while the table is hidden, as in a closed toggle", () => {
    const { editor } = setup();
    let hidden = true;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const size = hidden && this.closest("table") !== null ? 0 : 100;
      return { left: 0, top: 0, width: size, height: size, right: size, bottom: size } as DOMRect;
    });
    caret(editor, "c");
    expect(buttons()).toEqual([]);
    hidden = false;
    act(() => void fireEvent(window, new Event("resize")));
    expect(buttons()).toEqual(ALL);
  });

  it("lists what can be done now, though nothing has moved", () => {
    const { editor } = setup();
    caret(editor, "a");
    choose("Row 1", "Use as a header");
    press("Row 1");
    expect(screen.getByRole("menuitem", { name: "Stop using as a header" })).toBeTruthy();
  });

  it("keeps the plus buttons while the mouse crosses to them, and no further off", () => {
    const { editor } = setup();
    const x = cellDom(editor, "x").closest("table")!;
    vi.spyOn(x, "getBoundingClientRect").mockReturnValue({ left: 100, right: 200, top: 100, bottom: 140, width: 100, height: 40 } as DOMRect);
    const at = (clientX: number, clientY: number) => act(() => fireEvent.pointerMove(editor.view.dom, { pointerType: "mouse", clientX, clientY }));
    for (const [cx, cy] of [[206, 120], [150, 146], [94, 120], [150, 94]] as const) {
      move(cellDom(editor, "x"));
      at(cx, cy);
      expect(buttons(), `${cx},${cy}`).toHaveLength(2);
    }
    for (const [cx, cy] of [[207, 120], [150, 147], [93, 120], [150, 93]] as const) {
      move(cellDom(editor, "x"));
      at(cx, cy);
      expect(buttons(), `${cx},${cy}`).toEqual([]);
    }
  });

  it("goes with the table: its last row, or someone taking out the one under the mouse", () => {
    const { editor } = setup();
    caret(editor, "x");
    choose("Row 1", "Delete row");
    expect(grids(editor)).toEqual([GRID]);
    expect(buttons()).toEqual([]);
    move(cellDom(editor, "a"));
    expect(buttons()).toHaveLength(2);
    act(() => editor.view.dispatch(editor.state.tr.delete(7, 7 + editor.state.doc.child(1).nodeSize)));
    expect(buttons()).toEqual([]);
  });

  it("keeps its buttons within the page where a wide table scrolls in it", () => {
    const { editor } = setup();
    const rect = (left: number, width: number) => ({ left, top: 0, width, height: 40, right: left + width, bottom: 40, x: left, y: 0, toJSON: () => null }) as DOMRect;
    let scrolled = 0;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches(".ProseMirror")) return rect(16, 340);
      if (this.matches("table")) return rect(28 - scrolled, 600);
      if (this.matches("td")) return rect((this.textContent === "d" ? 328 : 28) - scrolled, 300);
      return rect(0, 375);
    });
    (editor.view.dom as HTMLElement).style.overflowX = "auto";
    caret(editor, "d");
    // The table's end, and the middle of the cursor's column, are out of sight.
    expect(buttons()).toEqual(["Row 2", "Add a row"]);
    scrolled = 272;
    act(() => fireEvent.scroll(editor.view.dom));
    expect(buttons()).toEqual(["Row 2", "Column 2", "Add a column", "Add a row"]);
    expect(screen.getByRole("button", { name: "Add a column" }).style.left).toBe("328px");
    expect(screen.getByRole("button", { name: "Row 2" }).parentElement!.style.left).toBe("28px");
    expect(screen.getByRole("button", { name: "Add a row" }).style.width).toBe("328px");
    (editor.view.dom as HTMLElement).style.overflowX = "";
    act(() => void fireEvent(window, new Event("resize")));
    expect(screen.getByRole("button", { name: "Add a column" }).style.left).toBe("356px");
  });

  it("leaves nothing listening once it is gone", () => {
    const { editor, view } = setup();
    caret(editor, "a");
    view.unmount();
    expect(() => {
      move(cellDom(editor, "x"));
      fireEvent.pointerDown(document.body);
      fireEvent.focusIn(editor.view.dom);
      editor.commands.insertContent("z");
    }).not.toThrow();
    expect(buttons()).toEqual([]);
  });
});
