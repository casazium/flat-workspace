// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { yDocToDoc } from "../index.ts";
import { cursorIn, mountBlocks, p, unmountAll } from "./setup.ts";
import { press, typeText } from "./testing.ts";

afterEach(unmountAll);
const types = (json: { content?: Array<{ type: string }> }) => (json.content ?? []).map((n) => n.type);
const list = (type: string, ...items: string[]) => ({ type, attrs: { id: `b_${type}` }, content: items.map((t, i) => ({ type: "listItem", attrs: { id: `b_li${i}_${t}` }, content: [p(t, `b_p${i}_${t}`)] })) });
const todo = (text: string, checked = false, id = `b_t_${text}`) => ({ type: "todo", attrs: { id, checked }, content: [p(text, `${id}_p`)] });
const cells = (...rows: string[][]) => ({ type: "table", attrs: { id: "b_table" }, content: rows.map((r) => ({ type: "tableRow", content: r.map((t, i) => ({ type: "tableCell", content: [p(t, `b_c_${t}_${i}`)] })) })) });

describe("positive", () => {
  it("toggles marks with the usual shortcuts", () => {
    const { editor } = mountBlocks([p("word", "b_1")]);
    editor.commands.selectAll();
    for (const [combo, mark] of [["Mod-b", "bold"], ["Mod-i", "italic"], ["Mod-u", "underline"], ["Mod-Shift-x", "strike"], ["Mod-e", "inlineCode"]] as const) {
      expect(press(editor, combo), combo).toBe(true);
      expect(editor.isActive(mark), mark).toBe(true);
    }
  });

  it("makes a new item on Enter in a list item, and a new unchecked to-do in a checked one", () => {
    const { editor, ydoc } = mountBlocks([list("bulletList", "one"), todo("done", true)]);
    cursorIn(editor, "one");
    press(editor, "Enter");
    typeText(editor, "two");
    cursorIn(editor, "done");
    press(editor, "Enter");
    typeText(editor, "next");
    const json = editor.getJSON();
    expect(json.content![0]!.content).toHaveLength(2);
    expect(types(json)).toEqual(["bulletList", "todo", "todo"]);
    expect(json.content![2]!.attrs).toMatchObject({ checked: false });
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });

  it("moves between table cells with Tab and Shift-Tab, adding a row after the last cell", () => {
    const { editor, ydoc } = mountBlocks([cells(["a", "b"], ["c", "d"])]);
    cursorIn(editor, "a");
    press(editor, "Tab");
    typeText(editor, "!");
    press(editor, "Shift-Tab");
    typeText(editor, "?");
    cursorIn(editor, "d");
    press(editor, "Tab");
    typeText(editor, "new");
    const rows = editor.getJSON().content![0]!.content!;
    expect(rows).toHaveLength(3);
    expect(editor.state.doc.child(0).textContent).toBe("a?b!cdnew");
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });

  it("indents and outdents list items with Tab and Shift-Tab, and checks a to-do with Mod-Enter", () => {
    const { editor } = mountBlocks([list("bulletList", "one", "two"), todo("task")]);
    cursorIn(editor, "two");
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.doc.child(0).childCount).toBe(1);
    expect(press(editor, "Shift-Tab")).toBe(true);
    expect(editor.state.doc.child(0).childCount).toBe(2);
    cursorIn(editor, "task");
    press(editor, "Mod-Enter");
    expect(editor.state.doc.child(1).attrs["checked"]).toBe(true);
    press(editor, "Mod-Enter");
    expect(editor.state.doc.child(1).attrs["checked"]).toBe(false);
  });
});

describe("negative", () => {
  it("leaves Enter, Tab and Mod-Enter to the defaults outside lists, tables and to-dos", () => {
    const { editor } = mountBlocks([p("plain", "b_1")]);
    cursorIn(editor, "plain");
    const before = editor.state.doc;
    expect(press(editor, "Tab")).toBe(false);
    expect(press(editor, "Mod-Enter")).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("doesn't outdent with Backspace in the middle of an item, or past the first cell with Shift-Tab", () => {
    const { editor } = mountBlocks([list("bulletList", "one"), cells(["a", "b"])]);
    cursorIn(editor, "one");
    expect(press(editor, "Backspace")).toBe(false);
    cursorIn(editor, "a");
    expect(press(editor, "Shift-Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("a");
  });
});

describe("edge cases", () => {
  it("leaves a list or to-do on Enter in an empty item, and turns a heading back into a paragraph with Backspace", () => {
    const { editor, ydoc } = mountBlocks([list("bulletList", "one", ""), todo("", false, "b_empty"), { type: "heading", attrs: { id: "b_h", level: 2 }, content: [{ type: "text", text: "Head" }] }]);
    cursorIn(editor, "");
    press(editor, "Enter");
    expect(types(editor.getJSON())).toEqual(["bulletList", "paragraph", "todo", "heading"]);
    const emptyTodo = editor.state.doc.child(2);
    expect(emptyTodo.type.name).toBe("todo");
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 2);
    press(editor, "Enter");
    expect(types(editor.getJSON())).toEqual(["bulletList", "paragraph", "paragraph", "heading"]);
    cursorIn(editor, "Head");
    editor.commands.setTextSelection(editor.state.selection.from - 4);
    press(editor, "Backspace");
    expect(types(editor.getJSON())).toEqual(["bulletList", "paragraph", "paragraph", "paragraph"]);
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });

  it("outdents the first item with Backspace at its start, ending as a paragraph", () => {
    const { editor } = mountBlocks([list("bulletList", "only")]);
    cursorIn(editor, "only");
    editor.commands.setTextSelection(editor.state.selection.from - 4);
    expect(press(editor, "Backspace")).toBe(true);
    expect(types(editor.getJSON())).toEqual(["paragraph"]);
  });

  it("splits a list item in the middle of its text", () => {
    const { editor } = mountBlocks([list("orderedList", "onetwo")]);
    cursorIn(editor, "onetwo");
    editor.commands.setTextSelection(editor.state.selection.from - 3);
    press(editor, "Enter");
    const items = editor.state.doc.child(0);
    expect([items.child(0).textContent, items.child(1).textContent]).toEqual(["one", "two"]);
  });
});
