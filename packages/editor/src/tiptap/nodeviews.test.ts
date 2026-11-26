// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { mountBlocks, p, unmountAll } from "./setup.ts";

afterEach(unmountAll);
const todo = (checked: boolean) => ({ type: "todo", attrs: { id: "b_t", checked }, content: [p("task", "b_tp")] });
const toggle = { type: "toggle", attrs: { id: "b_g" }, content: [p("Summary", "b_s"), p("Hidden detail", "b_d")] };
const box = () => document.querySelector<HTMLInputElement>('[data-type="todo"] input[type="checkbox"]')!;
const button = () => document.querySelector<HTMLButtonElement>('[data-type="toggle"] .toggle-button')!;

describe("positive", () => {
  it("shows a to-do as a checkbox that stores checked when clicked", () => {
    const { editor } = mountBlocks([todo(false)]);
    expect(box().checked).toBe(false);
    box().checked = true;
    box().dispatchEvent(new Event("change"));
    expect(editor.state.doc.child(0).attrs["checked"]).toBe(true);
    expect(document.querySelector('[data-type="todo"]')!.getAttribute("data-checked")).toBe("true");
    expect(document.querySelector('[data-type="todo"]')!.getAttribute("data-id")).toBe("b_t");
  });

  it("opens and closes a toggle on screen without changing the document", () => {
    const { editor } = mountBlocks([toggle]);
    const before = editor.state.doc;
    const dom = document.querySelector('[data-type="toggle"]')!;
    expect(dom.getAttribute("data-open")).toBe("true");
    button().click();
    expect(dom.getAttribute("data-open")).toBe("false");
    expect(button().getAttribute("aria-expanded")).toBe("false");
    button().click();
    expect(dom.getAttribute("data-open")).toBe("true");
    expect(editor.state.doc.eq(before)).toBe(true);
  });
});

describe("negative", () => {
  it("doesn't change a to-do from a read-only editor", () => {
    const { editor } = mountBlocks([todo(true)], { editable: false });
    box().checked = false;
    box().dispatchEvent(new Event("change"));
    expect(editor.state.doc.child(0).attrs["checked"]).toBe(true);
    expect(box().checked).toBe(true);
  });
});

describe("edge cases", () => {
  it("follows a remote change to checked, and an id that changes", () => {
    const { editor } = mountBlocks([todo(false), toggle]);
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "checked", true).setNodeAttribute(0, "id", "b_new"));
    expect(box().checked).toBe(true);
    expect(document.querySelector('[data-type="todo"]')!.getAttribute("data-id")).toBe("b_new");
    const togglePos = editor.state.doc.child(0).nodeSize;
    editor.view.dispatch(editor.state.tr.setNodeAttribute(togglePos, "id", null));
    expect(document.querySelector('[data-type="toggle"]')!.hasAttribute("data-id")).toBe(false);
  });

  it("re-renders when a to-do becomes another block", () => {
    const { editor } = mountBlocks([todo(false)]);
    editor.commands.setTextSelection(3);
    editor.commands.lift("todo");
    expect(document.querySelector('[data-type="todo"]')).toBeNull();
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
  });
});
