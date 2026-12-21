// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EarlyText, type EarlyTextProps } from "./EarlyText.tsx";
import { PageEditor } from "./PageEditor.tsx";
import { fakeConnector, typeInto } from "./testing.ts";

/** Words typed before a page has opened, and how they get into it (decision 0124). */
afterEach(cleanup);

type Editor = NonNullable<EarlyTextProps["editor"]>;
/** A page's real editor, open, holding `lines`. */
function realEditor(lines: string[] = [], readOnly = false): Editor {
  const { connect, made } = fakeConnector();
  let editor: Editor | null = null;
  render(<PageEditor pageId="p_1" connect={connect} comments={{ onEditor: (e) => (editor = e ?? editor), onSelect: () => {} }} />);
  lines.forEach((line, i) => typeInto(made[0]!.doc, line, `b_${i}`));
  made[0]!.readOnly = readOnly;
  act(() => made[0]!.set("open", true));
  return editor!;
}
const lines = (editor: Editor) => Array.from({ length: editor.state.doc.childCount }, (_, i) => editor.state.doc.child(i).textContent);
function setup(over: Partial<EarlyTextProps> = {}) {
  const onKeep = vi.fn();
  const onDone = vi.fn();
  const view = (more: Partial<EarlyTextProps>) => <EarlyText editor={null} start="" focus onKeep={onKeep} onDone={onDone} {...over} {...more} />;
  const { rerender } = render(view({}));
  return { onKeep, onDone, field: screen.getAllByLabelText("Page text").at(-1) as HTMLTextAreaElement, again: (more: Partial<EarlyTextProps>) => rerender(view(more)) };
}
const write = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
/** Whether leaving the app now would be asked about first. */
const asks = () => {
  const event = new Event("beforeunload", { cancelable: true });
  dispatchEvent(event);
  return event.defaultPrevented;
};

describe("positive", () => {
  it("takes the keyboard, keeps each change, and gives the page a paragraph a line with the caret at the end", () => {
    const editor = realEditor();
    const { field, onKeep, onDone, again } = setup();
    expect(document.activeElement).toBe(field);
    write(field, "One\n\nThree");
    expect(onKeep).toHaveBeenLastCalledWith("One\n\nThree");
    expect(onDone).not.toHaveBeenCalled();
    again({ editor });
    expect(lines(editor)).toEqual(["One", "", "Three"]);
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
    expect(onKeep).toHaveBeenLastCalledWith("");
    expect(onDone).toHaveBeenCalledExactlyOnceWith(true);
  });
});

describe("negative", () => {
  it("waits, words and all, where the page can't be written", () => {
    const editor = realEditor(["Theirs"], true);
    expect(editor.isEditable).toBe(false);
    const { field, onDone, again } = setup();
    write(field, "Mine");
    again({ editor });
    expect(lines(editor)).toEqual(["Theirs"]);
    expect(onDone).not.toHaveBeenCalled();
    expect(field.value).toBe("Mine");
  });

  it("says the keyboard is elsewhere when it is, so it isn't taken", () => {
    const editor = realEditor();
    const { field, onDone, again } = setup();
    write(field, "Mine");
    const other = document.body.appendChild(document.createElement("input"));
    other.focus();
    again({ editor });
    expect(lines(editor)).toEqual(["Mine"]);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(false);
    expect(document.activeElement).toBe(other);
    other.remove();
  });
});

describe("edge cases", () => {
  it("goes above what the page already holds, and changes nothing with nothing typed", () => {
    const editor = realEditor(["Theirs"]);
    const one = setup({ start: "Mine", focus: false });
    expect(document.activeElement).not.toBe(one.field);
    one.again({ editor });
    expect(lines(editor)).toEqual(["Mine", "Theirs"]);
    expect(editor.state.selection.from).toBe(5);
    const before = editor.state.doc;
    const two = setup({ editor });
    expect(two.onDone).toHaveBeenCalledOnce();
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("finishes a word being composed first", () => {
    const editor = realEditor();
    const { field, onDone, again } = setup();
    fireEvent.compositionStart(field);
    write(field, "に");
    again({ editor });
    expect(onDone).not.toHaveBeenCalled();
    write(field, "日本");
    fireEvent.compositionEnd(field);
    expect(lines(editor)).toEqual(["日本"]);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("asks before the app closes only while it holds words", () => {
    const { field } = setup();
    expect(asks()).toBe(false);
    write(field, "Mine");
    expect(asks()).toBe(true);
    write(field, "");
    expect(asks()).toBe(false);
    write(field, "Mine");
    cleanup();
    expect(asks()).toBe(false);
  });
});
