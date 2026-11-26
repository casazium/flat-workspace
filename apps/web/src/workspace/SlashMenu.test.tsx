// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { editingExtensions, mountEditor, RefStore, slashState } from "@workspace/editor/tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { SlashMenu } from "./SlashMenu.tsx";

type Editor = ReturnType<typeof mountEditor>;
const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

/** An editor on one empty paragraph, with "/query" typed into it, and the menu rendered beside it. */
function setup(query = "", refs?: RefStore) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_p" } }] }), extensions: editingExtensions() });
  editors.push(editor);
  render(<SlashMenu editor={editor} {...(refs === undefined ? {} : { refs })} />);
  act(() => {
    editor.commands.setTextSelection(1);
    editor.commands.insertContent(`/${query}`);
  });
  return editor;
}
const options = () => screen.queryAllByRole("option").map((o) => o.querySelector("strong")!.textContent);

describe("positive", () => {
  it("lists the matching blocks under the slash and makes the one clicked", () => {
    const editor = setup("head");
    expect(options()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
    expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
    act(() => fireEvent.mouseEnter(screen.getAllByRole("option")[1]!));
    expect(screen.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
    act(() => fireEvent.click(screen.getAllByRole("option")[1]!));
    expect(editor.state.doc.child(0).type.name).toBe("heading");
    expect(editor.state.doc.child(0).attrs["level"]).toBe(2);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("asks for an image link and description, then adds the image", () => {
    const editor = setup("ima");
    act(() => fireEvent.click(screen.getByRole("option")));
    fireEvent.change(screen.getByLabelText("Image link"), { target: { value: " https://images.example.test/a.png " } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "A chart" } });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Add image" })));
    expect(editor.state.doc.child(0).attrs).toMatchObject({ url: "https://images.example.test/a.png", alt: "A chart" });
    expect(document.querySelector("img")!.getAttribute("referrerpolicy")).toBe("no-referrer");
  });
});

describe("positive, links", () => {
  it("adds a link card from a link", () => {
    const editor = setup("card");
    act(() => fireEvent.click(screen.getByRole("option")));
    expect(screen.queryByLabelText("Description")).toBeNull();
    fireEvent.change(screen.getByLabelText("Link"), { target: { value: "https://docs.example.test/guide" } });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Add link card" })));
    expect(editor.state.doc.child(0).attrs).toMatchObject({ url: "https://docs.example.test/guide", title: null });
  });

  it("links to a page picked from a filtered list, or the first match on Enter", () => {
    const refs = new RefStore();
    refs.setPages([{ id: "p_plan", title: "Launch plan", icon: "🗺️" }, { id: "p_notes", title: "Notes", icon: null }, { id: "p_u", title: "", icon: null }]);
    const editor = setup("page", refs);
    act(() => fireEvent.click(screen.getByRole("option")));
    const names = () => screen.getAllByRole("option").map((o) => o.textContent);
    expect(names()).toEqual(["🗺️ Launch plan", "Notes", "Untitled"]);
    fireEvent.change(screen.getByPlaceholderText("Search pages"), { target: { value: "not" } });
    expect(names()).toEqual(["Notes"]);
    act(() => fireEvent.click(screen.getAllByRole("option")[0]!));
    expect(editor.state.doc.child(0).attrs).toMatchObject({ pageId: "p_notes" });
    cleanup();
    const again = setup("page", refs);
    act(() => fireEvent.click(screen.getByRole("option")));
    fireEvent.change(screen.getByPlaceholderText("Search pages"), { target: { value: "launch" } });
    act(() => void fireEvent.submit(screen.getByPlaceholderText("Search pages").closest("form")!));
    expect(again.state.doc.child(0).attrs).toMatchObject({ pageId: "p_plan" });
  });
});

describe("negative", () => {
  it("shows no pages when none match, and Enter then does nothing; Cancel and Escape close the picker", () => {
    const editor = setup("page");
    act(() => fireEvent.click(screen.getByRole("option")));
    expect(screen.getByText("No pages match.")).toBeTruthy();
    act(() => void fireEvent.submit(screen.getByPlaceholderText("Search pages").closest("form")!));
    expect(editor.state.doc.textContent).toBe("/page");
    act(() => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(screen.getAllByRole("option").map((o) => o.querySelector("strong")!.textContent)).toEqual(["Link to page"]);
    act(() => fireEvent.click(screen.getByRole("option")));
    act(() => void fireEvent.keyDown(screen.getByPlaceholderText("Search pages"), { key: "Escape" }));
    expect((slashState(editor.state) as { asking: unknown }).asking).toBeNull();
  });

  it("says when a link card can't go where the slash is", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const list = { type: "bulletList", attrs: { id: "b_l" }, content: [{ type: "listItem", attrs: { id: "b_i" }, content: [{ type: "paragraph", attrs: { id: "b_p" } }] }] };
    const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content: [list] }), extensions: editingExtensions() });
    editors.push(editor);
    render(<SlashMenu editor={editor} />);
    act(() => {
      editor.commands.setTextSelection(3);
      editor.commands.insertContent("/card");
    });
    act(() => fireEvent.click(screen.getByRole("option")));
    fireEvent.change(screen.getByLabelText("Link"), { target: { value: "https://e.test" } });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Add link card" })));
    expect(screen.getByRole("alert").textContent).toBe("A link card can't go here.");
  });
});

describe("negative, links", () => {
  it("refuses a link that isn't http or https, keeping the form open", () => {
    const editor = setup("image");
    act(() => fireEvent.click(screen.getByRole("option")));
    for (const bad of ["javascript:alert(1)", "data:image/png;base64,AA", "images/a.png", ""]) {
      fireEvent.change(screen.getByLabelText("Image link"), { target: { value: bad } });
      act(() => fireEvent.click(screen.getByRole("button", { name: "Add image" })));
      expect(screen.getByRole("alert").textContent).toBe("Use a link that starts with https:// or http://");
    }
    expect(editor.state.doc.textContent).toBe("/image");
  });

  it("shows nothing when the menu isn't open, and says when nothing matches", () => {
    const editor = setup("nothingmatches");
    expect(screen.getByRole("status").textContent).toBe("No matching blocks");
    act(() => void editor.commands.insertContent(" "));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("edge cases", () => {
  it("cancels the image form with the button or Escape, back to the list", () => {
    const editor = setup("image");
    act(() => fireEvent.click(screen.getByRole("option")));
    act(() => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(options()).toEqual(["Image"]);
    act(() => fireEvent.click(screen.getByRole("option")));
    act(() => void fireEvent.keyDown(screen.getByLabelText("Image link"), { key: "Escape" }));
    expect((slashState(editor.state) as { asking: unknown }).asking).toBeNull();
  });

  it("says when an image can't go where the slash is", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const list = { type: "bulletList", attrs: { id: "b_l" }, content: [{ type: "listItem", attrs: { id: "b_i" }, content: [{ type: "paragraph", attrs: { id: "b_p" } }] }] };
    const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content: [list] }), extensions: editingExtensions() });
    editors.push(editor);
    render(<SlashMenu editor={editor} />);
    act(() => {
      editor.commands.setTextSelection(3);
      editor.commands.insertContent("/image");
    });
    act(() => fireEvent.click(screen.getByRole("option")));
    fireEvent.change(screen.getByLabelText("Image link"), { target: { value: "https://e.test/a.png" } });
    act(() => fireEvent.click(screen.getByRole("button", { name: "Add image" })));
    expect(screen.getByRole("alert").textContent).toBe("An image can't go here.");
  });

  it("stops listening when unmounted", () => {
    const editor = setup("");
    cleanup();
    expect(() => act(() => void editor.commands.insertContent("x"))).not.toThrow();
  });
});
