// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { jsonToYDoc, yDocToDoc } from "@workspace/editor";
import { editingExtensions, mentionState, mountEditor, RefStore } from "@workspace/editor/tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { MentionMenu } from "./MentionMenu.tsx";

type Editor = ReturnType<typeof mountEditor>;
const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
function setup(text: string) {
  const refs = new RefStore();
  refs.setMembers([{ id: "u_ada", name: "Ada" }]);
  refs.setPages([{ id: "p_plan", title: "Plan", icon: null }]);
  const element = document.createElement("div");
  document.body.append(element);
  const ydoc = jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_p" } }] });
  const editor = mountEditor({ element, ydoc, extensions: editingExtensions({ refs }) });
  editors.push(editor);
  render(<MentionMenu editor={editor} />);
  act(() => {
    editor.commands.setTextSelection(1);
    editor.commands.insertContent(text);
  });
  return { editor, ydoc };
}

describe("positive", () => {
  it("lists matches with their kind and inserts the one clicked", () => {
    const { ydoc } = setup("@");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["AdaPerson", "PlanPage", "TodayDate", "TomorrowDate", "YesterdayDate"]);
    act(() => fireEvent.mouseEnter(options[1]!));
    expect(screen.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
    act(() => fireEvent.click(screen.getAllByRole("option")[1]!));
    expect(yDocToDoc(ydoc).firstChild!.child(0).attrs).toEqual({ kind: "page", targetId: "p_plan" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("negative", () => {
  it("shows nothing when nothing matches or no @ is being typed", () => {
    const { editor } = setup("@zzz");
    expect(mentionState(editor.state).active).toBe(true);
    expect(screen.queryByRole("listbox")).toBeNull();
    act(() => void editor.commands.insertContent(" plain"));
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("edge cases", () => {
  it("follows the query as it is typed, and stops listening when unmounted", () => {
    const { editor } = setup("@a");
    expect(screen.getAllByRole("option").map((o) => o.querySelector("strong")!.textContent)).toEqual(["Ada", "Plan"]);
    act(() => void editor.commands.insertContent("d"));
    expect(screen.getAllByRole("option").map((o) => o.querySelector("strong")!.textContent)).toEqual(["Ada"]);
    cleanup();
    expect(() => act(() => void editor.commands.insertContent("a"))).not.toThrow();
  });
});
