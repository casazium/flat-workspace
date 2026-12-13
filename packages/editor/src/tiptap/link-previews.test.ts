// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { yDocToDoc } from "../index.ts";
import { acceptLinkOffer, ASK_EVENT, dismissLinkOffer, linkOffer, type LinkTitle } from "./link-previews.ts";
import { cursorIn, mountBlocks, p, unmountAll } from "./setup.ts";
import { runSlashItem } from "./slash.ts";
import { press, typeText } from "./testing.ts";

/**
 * Link cards' titles (M1b PR 3, decision 0074): asked for once when a card is made, written in without a step to undo,
 * never over a card that changed meanwhile; and the pasted link's offer to become a card.
 */
afterEach(unmountAll);

const URL_ = "https://example.com/post";

/** A title the test answers when it chooses, recording each address asked for. */
function titles() {
  const asked: string[] = [];
  const pending: Array<(title: string | null) => void> = [];
  const title: LinkTitle = (url) => {
    asked.push(url);
    return new Promise((answer) => pending.push(answer));
  };
  const answer = async (value: string | null, i = 0) => {
    pending[i]!(value);
    await new Promise((r) => setTimeout(r, 0));
  };
  const fail = async (i = 0) => {
    pending[i]!(Promise.reject(new Error("offline")) as unknown as null);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { title, asked, answer, fail };
}

const cards = (editor: Editor): PMNode[] => {
  const found: PMNode[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "linkCard") found.push(node);
  });
  return found;
};

function slashCard(editor: Editor, url = URL_) {
  cursorIn(editor, "");
  typeText(editor, "/link");
  expect(runSlashItem(editor, "linkCard", { url })).toBe(true);
}

function paste(editor: Editor, text: string, files: File[] = []): boolean {
  const view = editor.view;
  const data = { getData: (type: string) => (type === "text/plain" ? text : ""), files };
  const event = { clipboardData: data, preventDefault: () => {} } as unknown as ClipboardEvent;
  return view.someProp("handlePaste", (f) => f(view, event, view.state.doc.slice(0, 0))) === true;
}

describe("positive", () => {
  it("asks once for a card made from the menu, and fills its title in as one undo step with the card", async () => {
    const t = titles();
    const { editor, ydoc } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    slashCard(editor);
    expect(cards(editor).map((c) => c.attrs["title"])).toEqual([null]);
    expect(t.asked).toEqual([URL_]);
    await t.answer("A post");
    expect(cards(editor)[0]!.attrs).toMatchObject({ url: URL_, title: "A post" });
    expect(yDocToDoc(ydoc).firstChild!.attrs["title"]).toBe("A post");
    expect(editor.view.dom.querySelector(".link-card strong")!.textContent).toBe("A post");
    // One undo takes the card away, title and all: the title was never a step of its own.
    editor.commands.undo();
    expect(cards(editor)).toEqual([]);
    expect(t.asked).toHaveLength(1);
  });

  it("makes a pasted link a link, and offers to show it as a card where it is the whole paragraph", async () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    expect(paste(editor, `  ${URL_}\n`)).toBe(true);
    const paragraph = editor.state.doc.firstChild!;
    expect(paragraph.textContent).toBe(URL_);
    expect(paragraph.firstChild!.marks.map((m) => [m.type.name, m.attrs["href"]])).toEqual([["link", URL_]]);
    expect(linkOffer(editor.state)).toEqual({ from: 0, to: paragraph.nodeSize, url: URL_ });
    expect(acceptLinkOffer(editor)).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe("linkCard");
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    expect(editor.state.selection.$from.parent).toBe(editor.state.doc.child(1));
    expect(linkOffer(editor.state)).toBeNull();
    expect(t.asked).toEqual([URL_]);
    await t.answer("Pasted post");
    expect(cards(editor)[0]!.attrs["title"]).toBe("Pasted post");
  });

  it("lets a card without a title ask again from its button, which goes once it has one", async () => {
    const t = titles();
    const { editor } = mountBlocks([{ type: "linkCard", attrs: { id: "b_c", url: URL_, title: null } }, p("", "b_p")], { editing: { linkTitle: t.title } });
    expect(editor.view.dom.getAttribute("data-link-titles")).toBe("on");
    const button = editor.view.dom.querySelector<HTMLButtonElement>(".link-card-ask")!;
    expect(button.textContent).toBe("Get title");
    button.click();
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Getting title…");
    button.click();
    expect(t.asked).toEqual([URL_]);
    await t.answer("Found later");
    expect(cards(editor)[0]!.attrs["title"]).toBe("Found later");
    expect(editor.view.dom.querySelector(".link-card-ask")).toBeNull();
  });
});

describe("negative", () => {
  it("asks nothing and offers nothing where the editor can't ask, but a pasted link is still a link", () => {
    const { editor } = mountBlocks([p("", "b_p")]);
    slashCard(editor);
    expect(editor.view.dom.hasAttribute("data-link-titles")).toBe(false);
    cursorIn(editor, "");
    expect(paste(editor, URL_)).toBe(true);
    expect(editor.state.doc.lastChild!.firstChild!.marks[0]!.attrs["href"]).toBe(URL_);
    expect(linkOffer(editor.state)).toBeNull();
    expect(acceptLinkOffer(editor)).toBe(false);
  });

  it("leaves a card as it is when no title comes, or the asking fails, and says so on its button", async () => {
    const t = titles();
    const { editor } = mountBlocks([{ type: "linkCard", attrs: { id: "b_c", url: URL_, title: null } }], { editing: { linkTitle: t.title } });
    const button = editor.view.dom.querySelector<HTMLButtonElement>(".link-card-ask")!;
    button.click();
    await t.answer(null);
    expect(cards(editor)[0]!.attrs["title"]).toBeNull();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("No title found. Try again");
    button.click();
    await t.fail(1);
    expect(cards(editor)[0]!.attrs["title"]).toBeNull();
    expect(button.textContent).toBe("No title found. Try again");
  });

  it("never writes a title over a card that changed, was given a title, or went while it was asked for", async () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    slashCard(editor, "https://example.com/a");
    slashCard(editor, "https://example.com/b");
    slashCard(editor, "https://example.com/c");
    const [a, b] = cards(editor);
    const posOf = (id: string) => {
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.attrs["id"] === id) at = pos;
      });
      return at;
    };
    editor.view.dispatch(editor.state.tr.setNodeAttribute(posOf(a!.attrs["id"]), "url", "https://example.com/elsewhere"));
    editor.view.dispatch(editor.state.tr.setNodeAttribute(posOf(b!.attrs["id"]), "title", "Mine"));
    const c = cards(editor)[2]!;
    editor.view.dispatch(editor.state.tr.delete(posOf(c.attrs["id"]), posOf(c.attrs["id"]) + c.nodeSize));
    await t.answer("Title A", 0);
    await t.answer("Title B", 1);
    await t.answer("Title C", 2);
    expect(cards(editor).map((card) => card.attrs["title"])).toEqual([null, "Mine"]);
  });

  it("leaves pasted text that isn't a lone web address, files, and pastes into code, to the editor", () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p"), { type: "code", attrs: { id: "b_code", language: null }, content: [{ type: "text", text: "x" }] }], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    for (const text of ["", "hello", "https://example.com/a https://example.com/b", "javascript:alert(1)", "mailto:a@example.com", "example.com", "ftp://example.com/"]) {
      expect(paste(editor, text), text).toBe(false);
    }
    expect(paste(editor, URL_, [new File(["x"], "x.png")])).toBe(false);
    cursorIn(editor, "x");
    expect(paste(editor, URL_)).toBe(false);
  });

  it("asks nothing from a read-only page, and its button does nothing", async () => {
    const t = titles();
    const { editor } = mountBlocks([{ type: "linkCard", attrs: { id: "b_c", url: URL_, title: null } }, p("", "b_p")], { editable: false, editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    expect(paste(editor, URL_)).toBe(false);
    let told: boolean | null = null;
    editor.view.dom.querySelector(".link-card-ask")!.dispatchEvent(new CustomEvent(ASK_EVENT, { bubbles: true, detail: { done: (titled: boolean) => (told = titled) } }));
    expect(told).toBe(false);
    expect(t.asked).toEqual([]);
  });
});

describe("edge cases", () => {
  it("drops the offer on the next key or when the editor loses focus, but not on a modifier alone or a cursor move", () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p"), p("", "b_q"), p("other", "b_o")], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    paste(editor, URL_);
    expect(linkOffer(editor.state)).not.toBeNull();
    for (const key of ["Shift", "Control", "Meta", "Alt"]) press(editor, key);
    cursorIn(editor, "other");
    expect(linkOffer(editor.state)).not.toBeNull();
    press(editor, "ArrowDown");
    expect(linkOffer(editor.state)).toBeNull();
    // The first paragraph holds the first link now: this goes in the second.
    cursorIn(editor, "");
    paste(editor, URL_);
    expect(linkOffer(editor.state)).not.toBeNull();
    editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(linkOffer(editor.state)).toBeNull();
    paste(editor, URL_);
    dismissLinkOffer(editor);
    expect(linkOffer(editor.state)).toBeNull();
    dismissLinkOffer(editor);
    expect(t.asked).toEqual([]);
  });

  it("takes the offer on Mod-Enter, and leaves other Enters to the editor", async () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    paste(editor, URL_);
    expect(press(editor, "Mod-Enter")).toBe(true);
    expect(cards(editor).map((c) => c.attrs["url"])).toEqual([URL_]);
    expect(t.asked).toEqual([URL_]);
    // Shift-Enter isn't the shortcut: it ends the offer like any other key.
    const other = mountBlocks([p("", "b_x")], { editing: { linkTitle: t.title } }).editor;
    cursorIn(other, "");
    paste(other, URL_);
    press(other, "Shift-Mod-Enter");
    expect(linkOffer(other.state)).toBeNull();
    expect(cards(other)).toEqual([]);
  });

  it("keeps the offer on a new page's first paragraph, whose id comes after the paste, and through a collaborator's edit", () => {
    const t = titles();
    // A new page's paragraph has no id until its first edit: the block-id plugin gives it one right after the paste.
    const { editor } = mountBlocks([{ type: "paragraph", attrs: { id: null } }], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    paste(editor, URL_);
    expect(typeof editor.state.doc.firstChild!.attrs["id"]).toBe("string");
    expect(linkOffer(editor.state)).not.toBeNull();
    // Someone else adds a paragraph above: the offer moves with the link.
    editor.view.dispatch(editor.state.tr.insert(0, editor.state.schema.nodes["paragraph"]!.create({ id: "b_above" }, editor.state.schema.text("Above"))));
    const offer = linkOffer(editor.state)!;
    expect(editor.state.doc.nodeAt(offer.from)!.textContent).toBe(URL_);
    expect(acceptLinkOffer(editor)).toBe(true);
    expect(editor.state.doc.child(0).textContent).toBe("Above");
    expect(editor.state.doc.child(1).type.name).toBe("linkCard");
  });

  it("offers no card for a link pasted beside other text, or into a heading", () => {
    const t = titles();
    const { editor } = mountBlocks([p("See ", "b_p"), { type: "heading", attrs: { id: "b_h", level: 2 }, content: [] }], { editing: { linkTitle: t.title } });
    cursorIn(editor, "See ");
    expect(paste(editor, URL_)).toBe(true);
    expect(editor.state.doc.firstChild!.textContent).toBe(`See ${URL_}`);
    expect(linkOffer(editor.state)).toBeNull();
    cursorIn(editor, "");
    expect(paste(editor, URL_)).toBe(true);
    expect(linkOffer(editor.state)).toBeNull();
  });

  it("refuses an offer gone stale, gone, on a page turned read-only, or where a card can't go, changing nothing", () => {
    const t = titles();
    const list = { type: "bulletList", attrs: { id: "b_l" }, content: [{ type: "listItem", attrs: { id: "b_li" }, content: [p("", "b_lp")] }] };
    const { editor } = mountBlocks([list], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    paste(editor, URL_);
    // A list item's first block must be a paragraph.
    const before = editor.state.doc;
    expect(acceptLinkOffer(editor)).toBe(false);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(linkOffer(editor.state)).toBeNull();
    // An edit inside the paragraph moves the offer with it, but it no longer holds the link alone: refused.
    const other = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } }).editor;
    cursorIn(other, "");
    paste(other, URL_);
    other.view.dispatch(other.state.tr.insertText("x", linkOffer(other.state)!.to - 1));
    expect(acceptLinkOffer(other)).toBe(false);
    expect(other.state.doc.firstChild!.textContent).toBe(`${URL_}x`);
    // The paragraph deleted: the offer goes with it.
    const third = mountBlocks([p("", "b_t"), p("keep", "b_k")], { editing: { linkTitle: t.title } }).editor;
    cursorIn(third, "");
    paste(third, URL_);
    third.view.dispatch(third.state.tr.delete(0, third.state.doc.firstChild!.nodeSize));
    expect(linkOffer(third.state)).toBeNull();
    // The page turned read-only between the paste and the click.
    const fourth = mountBlocks([p("", "b_f")], { editing: { linkTitle: t.title } }).editor;
    cursorIn(fourth, "");
    paste(fourth, URL_);
    fourth.setEditable(false);
    expect(acceptLinkOffer(fourth)).toBe(false);
    expect(cards(fourth)).toEqual([]);
    expect(t.asked).toEqual([]);
  });

  it("writes nothing once the editor is gone, and asks for one card once however often it's asked", async () => {
    const t = titles();
    const { editor } = mountBlocks([{ type: "linkCard", attrs: { id: "b_c", url: URL_, title: null } }, p("", "b_p")], { editing: { linkTitle: t.title } });
    const told: boolean[] = [];
    const button = () => editor.view.dom.querySelector<HTMLButtonElement>(".link-card-ask")!;
    button().dispatchEvent(new CustomEvent(ASK_EVENT, { bubbles: true, detail: { done: (titled: boolean) => told.push(titled) } }));
    button().dispatchEvent(new CustomEvent(ASK_EVENT, { bubbles: true, detail: { done: (titled: boolean) => told.push(titled) } }));
    expect(t.asked).toHaveLength(1);
    const view = editor.view;
    const dispatched: unknown[] = [];
    const real = view.dispatch.bind(view);
    view.dispatch = (tr) => (dispatched.push(tr), real(tr));
    editor.destroy();
    await t.answer("Too late");
    expect(dispatched).toEqual([]);
    expect(told).toEqual([false, false]);
  });

  it("answers a click made while the first ask runs with that ask's answer, not at once", async () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    slashCard(editor);
    const button = editor.view.dom.querySelector<HTMLButtonElement>(".link-card-ask")!;
    button.click();
    expect(button.textContent).toBe("Getting title…");
    expect(t.asked).toHaveLength(1);
    await t.answer("Came later");
    expect(cards(editor)[0]!.attrs["title"]).toBe("Came later");
  });

  it("writes no title into a page that turned read-only while it was asked for", async () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    slashCard(editor);
    editor.setEditable(false);
    await t.answer("Not now");
    expect(cards(editor)[0]!.attrs["title"]).toBeNull();
  });

  it("asks for a card whose block had no id yet once the id is given, in the same change", async () => {
    const t = titles();
    const { editor } = mountBlocks([p("", "b_p")], { editing: { linkTitle: t.title } });
    cursorIn(editor, "");
    paste(editor, URL_);
    acceptLinkOffer(editor);
    // The card got its id from the block-id plugin after the paste's transaction; the title was asked for all the same.
    expect(typeof cards(editor)[0]!.attrs["id"]).toBe("string");
    expect(t.asked).toEqual([URL_]);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(t.asked).toEqual([URL_]);
  });
});
