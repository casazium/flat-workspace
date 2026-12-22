// @vitest-environment happy-dom
import { jsonToYDoc } from "@workspace/editor";
import { editingExtensions, mountEditor } from "@workspace/editor/tiptap";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineAssist } from "../ai/InlineAssist.tsx";
import { ariaKeys, FormatTools, keysFor } from "./FormatTools.tsx";

/** The selection toolbar's formatting and links, in the page (decision 0125). */
const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Array<{ type: string; attrs?: Record<string, unknown> }> };
const text = (t: string, marks?: Json["marks"]): Json => ({ type: "text", text: t, ...(marks === undefined ? {} : { marks }) });
function editorOf(...content: Json[][]) {
  const element = document.createElement("div");
  document.body.append(element);
  const doc = { type: "doc", content: content.map((c) => ({ type: "paragraph", attrs: { id: null }, content: c })) };
  const editor = mountEditor({ element, ydoc: jsonToYDoc(doc), extensions: editingExtensions() });
  editors.push(editor);
  return editor;
}
function open(editor: ReturnType<typeof editorOf>, over: { comment?: boolean; ai?: boolean } = {}) {
  const status = over.ai === true ? { available: true, reason: null, where: null, privateAsked: false, privateAllowed: false, mcpEnabled: false } : null;
  render(<InlineAssist editor={editor} pageId="p_1" title="Doc" status={status} online privatePage={false} ask={async () => {}} allowPrivate={async () => {}} {...(over.comment === true ? { onComment: () => {} } : {})} />);
}
/** Selects `words` with the page focused, as a person would. */
function select(editor: ReturnType<typeof editorOf>, words: string) {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from === -1 && node.isText && node.text!.includes(words)) from = pos + node.text!.indexOf(words);
    return from === -1;
  });
  act(() => {
    editor.commands.setTextSelection({ from, to: from + words.length });
    editor.emit("focus", { editor, event: new FocusEvent("focus"), transaction: editor.state.tr });
  });
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = (name: string) => act(() => void fireEvent.click(button(name)));
/** The first paragraph as text runs and their marks. */
const runs = (editor: ReturnType<typeof editorOf>) => {
  const out: Array<[string, string[]]> = [];
  editor.state.doc.firstChild!.forEach((n) => out.push([n.text!, n.marks.map((m) => (m.type.name === "link" ? `link:${String(m.attrs["href"])}` : m.type.name))]));
  return out;
};
const address = () => screen.getByLabelText("Link address") as HTMLInputElement;
const typeAddress = (value: string) => {
  fireEvent.change(address(), { target: { value } });
  act(() => void fireEvent.submit(address().form!));
};

describe("positive", () => {
  it("puts each format on the selected words and takes it off again, showing which are on", () => {
    const editor = editorOf([text("Ship the plan today")]);
    open(editor, { comment: true, ai: true });
    select(editor, "the plan");
    expect(screen.getByRole("toolbar").textContent).toContain("Ask AI");
    // A press leaves the keyboard in the page, so the selection and its keys stay.
    for (const name of ["Bold", "Link"]) expect(fireEvent.mouseDown(button(name))).toBe(false);
    for (const name of ["Bold", "Italic", "Underline", "Strikethrough", "Code"]) press(name);
    expect(runs(editor)).toEqual([["Ship ", []], ["the plan", ["bold", "italic", "underline", "strike", "inlineCode"]], [" today", []]]);
    expect(["Bold", "Italic", "Code"].map((n) => button(n).getAttribute("aria-pressed"))).toEqual(["true", "true", "true"]);
    press("Bold");
    expect(button("Bold").getAttribute("aria-pressed")).toBe("false");
    expect(runs(editor)[1]![1]).not.toContain("bold");
    expect(button("Bold").title).toMatch(/^Bold \((Ctrl\+B|⌘B)\)$/);
    // While the address is typed, Ask AI and Comment step aside, and come back after.
    press("Link");
    expect(screen.queryByRole("button", { name: "Ask AI" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
    fireEvent.keyDown(address(), { key: "Escape" });
    expect(button("Ask AI")).toBeTruthy();
  });

  it("links the selected words to a typed address, then changes, opens and removes it", () => {
    const editor = editorOf([text("See the brief here")]);
    open(editor, { comment: true });
    select(editor, "the brief");
    press("Link");
    expect(document.activeElement).toBe(address());
    // The rest steps aside while the address is typed.
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
    typeAddress("example.com/brief");
    expect(runs(editor)).toEqual([["See ", []], ["the brief", ["link:https://example.com/brief"]], [" here", []]]);
    expect(screen.getByRole("button", { name: "Comment" })).toBeTruthy();
    expect(button("Link").getAttribute("aria-pressed")).toBe("true");

    const opened: string[] = [];
    vi.spyOn(window, "open").mockImplementation((url) => (opened.push(String(url)), null));
    press("Link");
    expect(address().value).toBe("https://example.com/brief");
    press("Open");
    expect(opened).toEqual(["https://example.com/brief"]);
    typeAddress("ada@example.com");
    expect(runs(editor)[1]).toEqual(["the brief", ["link:mailto:ada@example.com"]]);
    press("Link");
    press("Remove");
    expect(runs(editor)).toEqual([["See the brief here", []]]);
  });
});

describe("negative", () => {
  it("refuses an address that isn't one, says so, and changes nothing", () => {
    const editor = editorOf([text("Click me")]);
    open(editor);
    select(editor, "Click");
    press("Link");
    for (const wrong of ["javascript:alert(1)", "data:text/html,x", "not a link", "  "]) {
      typeAddress(wrong);
      expect(screen.getByRole("alert").textContent).toBe("That isn't a web or email address.");
      expect(address().getAttribute("aria-invalid")).toBe("true");
    }
    expect(runs(editor)).toEqual([["Click me", []]]);
    // Typing again clears the complaint.
    fireEvent.change(address(), { target: { value: "x" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers nothing where the page can't be edited, and changes nothing in a code block", () => {
    const editor = editorOf([text("Read only")]);
    act(() => editor.setEditable(false));
    open(editor);
    select(editor, "Read");
    expect(screen.queryByRole("toolbar")).toBeNull();
    cleanup();
    const element = document.createElement("div");
    document.body.append(element);
    const code = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content: [{ type: "code", attrs: { id: null, language: null }, content: [{ type: "text", text: "let x" }] }] }), extensions: editingExtensions() });
    editors.push(code);
    open(code);
    select(code, "let");
    // The buttons are there but off: marks don't go in code, and nothing blames the address.
    expect(["Bold", "Italic", "Code", "Link"].map((n) => button(n).disabled)).toEqual([true, true, true, true]);
    const before = code.state.doc;
    press("Bold");
    expect(code.state.doc.eq(before)).toBe(true);
    expect(screen.queryByLabelText("Link address")).toBeNull();
  });

  it("changes nothing once the page stops being editable with the toolbar or the link form up", () => {
    const editor = editorOf([text("Was editable")]);
    open(editor);
    select(editor, "Was");
    // Access taken away: TipTap says so with "update", not a transaction, and the toolbar goes.
    act(() => editor.setEditable(false));
    expect(screen.queryByRole("toolbar")).toBeNull();
    cleanup();
    // Buttons still drawn a moment longer change nothing, and the form closes.
    let linking = true;
    act(() => editor.setEditable(true));
    render(<FormatTools editor={editor} onLinking={(on) => (linking = on)} />);
    press("Link");
    fireEvent.change(address(), { target: { value: "e.com" } });
    act(() => editor.setEditable(false));
    act(() => void fireEvent.submit(address().form!));
    expect(screen.queryByLabelText("Link address")).toBeNull();
    expect(linking).toBe(false);
    press("Bold");
    expect(runs(editor)).toEqual([["Was editable", []]]);
  });
});

describe("edge cases", () => {
  it("Escape in the address goes back to the page with the selection kept, and the other buttons come back", () => {
    const editor = editorOf([text("Some words")]);
    open(editor, { comment: true });
    select(editor, "words");
    press("Link");
    fireEvent.keyDown(address(), { key: "Escape" });
    expect(screen.queryByLabelText("Link address")).toBeNull();
    expect(editor.state.selection.empty).toBe(false);
    expect(button("Comment")).toBeTruthy();
    // Gone with the toolbar while typing, it doesn't leave the next toolbar without its other buttons.
    press("Link");
    act(() => void editor.commands.setTextSelection(1));
    select(editor, "Some");
    expect(button("Comment")).toBeTruthy();
  });

  it("removes a whole link from part of it, and marks across a line that's part linked", () => {
    const editor = editorOf([text("A "), text("long link", [{ type: "link", attrs: { href: "https://e.com" } }]), text(" end")]);
    open(editor);
    select(editor, "link");
    expect(button("Bold").getAttribute("aria-pressed")).toBe("false");
    press("Link");
    press("Remove");
    expect(runs(editor)).toEqual([["A long link end", []]]);
    select(editor, "A long");
    press("Bold");
    press("Bold");
    expect(runs(editor)).toEqual([["A long link end", []]]);
  });

  it("closes the link form when other words are selected, so the address can't land on them", () => {
    const editor = editorOf([text("Ship the plan")]);
    open(editor, { comment: true });
    select(editor, "Ship");
    press("Link");
    fireEvent.change(address(), { target: { value: "a.com" } });
    // Widened from the same start counts too.
    select(editor, "Ship the");
    expect(screen.queryByLabelText("Link address")).toBeNull();
    press("Link");
    select(editor, "plan");
    expect(screen.queryByLabelText("Link address")).toBeNull();
    expect(button("Comment")).toBeTruthy();
    press("Link");
    expect(address().value).toBe("");
    expect(runs(editor)).toEqual([["Ship the plan", []]]);
  });

  it("names the keys as the reader's keyboard has them, for people and for screen readers", () => {
    expect([keysFor("Mod-B", true), keysFor("Mod-Shift-X", true), keysFor("Mod-B", false), keysFor("Mod-Shift-X", false)]).toEqual(["⌘B", "⌘⇧X", "Ctrl+B", "Ctrl+Shift+X"]);
    expect([ariaKeys("Mod-B", true), ariaKeys("Mod-Shift-X", false)]).toEqual(["Meta+B", "Control+Shift+X"]);
  });
});
