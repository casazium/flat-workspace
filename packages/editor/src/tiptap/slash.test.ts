// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { yDocToDoc } from "../index.ts";
import { cursorIn, mountBlocks, p, unmountAll } from "./setup.ts";
import { AI_ITEM, filterSlashItems, runSlashItem, setSlash, SLASH_ITEMS, slashState, takeSlashQuery } from "./slash.ts";
import { press, typeText } from "./testing.ts";

afterEach(unmountAll);

function opened(text = "") {
  const mounted = mountBlocks([p("", "b_p")]);
  cursorIn(mounted.editor, "");
  typeText(mounted.editor, `/${text}`);
  return mounted;
}

describe("positive", () => {
  it("opens on / in an empty paragraph with every item, and filters as you type", () => {
    const { editor } = opened();
    const menu = slashState(editor.state);
    expect(menu.active && menu.items.map((i) => i.id)).toEqual(SLASH_ITEMS.map((i) => i.id));
    typeText(editor, "hea");
    const filtered = slashState(editor.state);
    expect(filtered.active && filtered.items.map((i) => i.id)).toEqual(["h1", "h2", "h3"]);
  });

  it("moves the highlight with the arrow keys, wrapping, and runs the highlighted item on Enter", () => {
    const { editor, ydoc } = opened("list");
    const before = slashState(editor.state);
    expect(before.active && before.items.map((i) => i.id)).toEqual(["bullets", "numbers"]);
    press(editor, "ArrowDown");
    press(editor, "ArrowDown");
    press(editor, "ArrowUp");
    expect(slashState(editor.state).active && (slashState(editor.state) as { index: number }).index).toBe(1);
    press(editor, "Enter");
    expect(editor.state.doc.child(0).type.name).toBe("orderedList");
    expect(editor.state.doc.textContent).toBe("");
    expect(slashState(editor.state).active).toBe(false);
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });

  it("asks for a URL before making an image, then makes it", () => {
    const { editor, ydoc } = opened("image");
    press(editor, "Enter");
    const asking = slashState(editor.state);
    expect(asking.active && asking.asking).toBe("image");
    expect(press(editor, "ArrowDown")).toBe(false);
    expect(runSlashItem(editor, "image", { url: "https://images.example.test/cat.png", alt: "A cat" })).toBe(true);
    expect(editor.state.doc.child(0).attrs).toMatchObject({ url: "https://images.example.test/cat.png", alt: "A cat", attachmentId: null });
    expect(editor.view.dom.querySelector("img")!.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(() => yDocToDoc(ydoc)).not.toThrow();
  });
});

describe("negative", () => {
  it("doesn't open after text, in a heading, with a space, or with the cursor before the end", () => {
    const { editor } = mountBlocks([p("a", "b_a"), { type: "heading", attrs: { id: "b_h", level: 1 } }, p("", "b_e")]);
    cursorIn(editor, "a");
    typeText(editor, "/");
    expect(slashState(editor.state).active).toBe(false);
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
    typeText(editor, "/");
    expect(slashState(editor.state).active).toBe(false);
    cursorIn(editor, "");
    typeText(editor, "/x y");
    expect(slashState(editor.state).active).toBe(false);
  });

  it("refuses an image without a safe web URL, and does nothing when the menu is closed", () => {
    const { editor } = opened("image");
    for (const url of [undefined, "javascript:alert(1)", "mailto:a@b.test", "data:image/png;base64,AA"]) expect(runSlashItem(editor, "image", url === undefined ? {} : { url })).toBe(false);
    expect(editor.state.doc.textContent).toBe("/image");
    press(editor, "Escape");
    expect(slashState(editor.state).active).toBe(false);
    expect(runSlashItem(editor, "h1")).toBe(false);
  });

  it("refuses a block that can't go where the paragraph is, changing nothing", () => {
    const { editor } = mountBlocks([{ type: "bulletList", attrs: { id: "b_l" }, content: [{ type: "listItem", attrs: { id: "b_li" }, content: [p("", "b_lp")] }] }]);
    cursorIn(editor, "");
    typeText(editor, "/div");
    expect(runSlashItem(editor, "divider")).toBe(false);
    expect(editor.state.doc.textContent).toBe("/div");
  });
});

describe("edge cases", () => {
  it("lists Ask AI last only while the app says AI is on, and asks for it rather than running it (M6)", () => {
    let on = false;
    const mounted = mountBlocks([p("", "b_p")], { editing: { ai: () => on } });
    cursorIn(mounted.editor, "");
    typeText(mounted.editor, "/");
    const off = slashState(mounted.editor.state);
    expect(off.active && off.items.some((i) => i.id === "ai")).toBe(false);
    on = true;
    typeText(mounted.editor, "ai");
    const listed = slashState(mounted.editor.state);
    expect(listed.active && listed.items).toEqual([AI_ITEM]);
    expect(press(mounted.editor, "Enter")).toBe(true);
    const asking = slashState(mounted.editor.state);
    expect(asking.active && asking.asking).toBe("ai");
    // The app, not the editor, answers it.
    expect(runSlashItem(mounted.editor, "ai")).toBe(false);
    expect(takeSlashQuery(mounted.editor)).toBe(true);
    expect(slashState(mounted.editor.state).active).toBe(false);
    expect(mounted.editor.state.doc.textContent).toBe("");
    // With the menu closed there's nothing to take.
    expect(takeSlashQuery(mounted.editor)).toBe(false);
    expect(filterSlashItems("assist", false, true).map((i) => i.id)).toEqual(["ai"]);
    expect(filterSlashItems("assist", false, false)).toEqual([]);
    // Habits from before AI keep working: "/" then Enter is still Text, and so is "/t".
    expect(filterSlashItems("", true, true).at(-1)).toEqual(AI_ITEM);
    expect(filterSlashItems("", true, true)[0]!.id).toBe("text");
    expect(filterSlashItems("t", false, true)[0]!.id).toBe("text");
    for (const word of ["write", "continue", "summarize", "w", "c", "s"]) expect(filterSlashItems(word, true, true).some((i) => i.id === "ai")).toBe(false);
  });

  it("stays closed after Escape until the paragraph stops being a slash query", () => {
    const { editor } = opened("ta");
    press(editor, "Escape");
    typeText(editor, "b");
    expect(slashState(editor.state).active).toBe(false);
    editor.commands.deleteRange({ from: 1, to: editor.state.doc.child(0).nodeSize - 1 });
    typeText(editor, "/");
    expect(slashState(editor.state).active).toBe(true);
  });

  it("shows no items for a query that matches nothing, and lets Enter fall through", () => {
    const { editor } = opened("zzz");
    const menu = slashState(editor.state);
    expect(menu.active && menu.items).toEqual([]);
    expect(press(editor, "ArrowDown")).toBe(false);
    expect(filterSlashItems("   ")).toHaveLength(SLASH_ITEMS.length);
    expect(filterSlashItems("CODE").map((i) => i.id)).toEqual(["code"]);
  });

  it("highlights by index and stops asking for a URL", () => {
    const { editor } = opened();
    setSlash(editor, { index: 3 });
    expect((slashState(editor.state) as { index: number }).index).toBe(3);
    setSlash(editor, { ask: "image" });
    setSlash(editor, { ask: null });
    expect((slashState(editor.state) as { asking: unknown }).asking).toBeNull();
    // Index 3 is Heading 3 (after Text, Heading 1 and Heading 2), and Tab chooses like Enter.
    press(editor, "Tab");
    expect(editor.state.doc.child(0).type.name).toBe("heading");
    expect(editor.state.doc.child(0).attrs["level"]).toBe(3);
  });
});
