// @vitest-environment happy-dom
import { NodeSelection, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";

import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDoc } from "../index.ts";
import { ASK_AGAIN_MS, attachmentsKey, BUSY_MS, CopiesBusy, NotCopied, type AttachmentSource } from "./attachments.ts";
import { editingExtensions } from "./editing.ts";
import { mountEditor } from "./mount.ts";
import { cursorIn, mountBlocks, p, unmountAll, type Mounted } from "./setup.ts";

/**
 * Cutting, copying and pasting blocks (decision 0160): every block comes back as it was, whatever a web page's HTML says
 * can't put a value in a page that the sync gate refuses, and a pasted file is given a copy that belongs to the page.
 */
beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

type Editor = Mounted["editor"];
const image = (attrs: object = {}) => ({ type: "image", attrs: { id: "b_img", attachmentId: "a_one", url: null, alt: "", width: null, ...attrs } });
const file = (attrs: object = {}) => ({ type: "file", attrs: { id: "b_file", attachmentId: "a_two", name: "notes.pdf", size: 12, ...attrs } });
/** What the clipboard holds after copying from `from` to `to`, as the browser is given it. */
function copied(editor: Editor, from = 0, to = editor.state.doc.content.size): string {
  return editor.view.serializeForClipboard(editor.state.doc.slice(from, to)).dom.innerHTML;
}
/** The document without block ids, which a paste renews. */
const plain = (editor: Editor): object[] =>
  (JSON.parse(JSON.stringify(editor.state.doc.toJSON(), (key, value: unknown) => (key === "id" ? undefined : value))) as { content: object[] }).content;
const empty = (attachments?: AttachmentSource, editable = true) => {
  const { editor } = mountBlocks([p("", "b_start")], { editable, editing: attachments === undefined ? {} : { attachments } });
  cursorIn(editor, "");
  return editor;
};
const files = (editor: Editor): string[] => {
  const ids: string[] = [];
  editor.state.doc.descendants((n) => {
    if (typeof n.attrs["attachmentId"] === "string") ids.push(n.attrs["attachmentId"]);
  });
  return ids;
};
/** Lets promises that are ready settle. */
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
/** A source that copies `a_x` to `mine_a_x`, noting what it was asked. */
function copier(answer: (id: string) => Promise<string> = async (id) => `mine_${id}`) {
  const asked: string[] = [];
  const told: Array<[string, string]> = [];
  const source: AttachmentSource = {
    url: (id) => `/api/attachments/${id}`,
    copy: (id) => {
      asked.push(id);
      return answer(id);
    },
    onError: (message, { name }) => told.push([name, message]),
  };
  return { asked, told, source };
}
const figure = (id: string, more = "") => `<figure data-type="image" data-attachment="${id}" ${more}></figure>`;

describe("positive", () => {
  it.each([
    ["an uploaded image, with its description and width", image({ alt: 'A "chart" <1>', width: 320 })],
    ["an image from the web", image({ attachmentId: null, url: "https://images.example.test/a.png?x=1&y=2", alt: "Hill", width: 40 })],
    ["a file, with its name and size", file({ name: "Résumé & notes.pdf" })],
    ["a file of unknown size", file({ size: null })],
    ["a link to a page", { type: "pageLink", attrs: { id: "b_1", pageId: "p_plan" } }],
    ["a link card, with its title", { type: "linkCard", attrs: { id: "b_1", url: "https://example.test/a", title: "A title" } }],
    ["a link card still without one", { type: "linkCard", attrs: { id: "b_1", url: "https://example.test/a", title: null } }],
    ["mentions of a person, a page and a day in a line", { type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { kind: "user", targetId: "u_1" } }, { type: "text", text: " about " }, { type: "mention", attrs: { kind: "page", targetId: "p_1" } }, { type: "mention", attrs: { kind: "date", targetId: "2026-12-26" } }] }],
    ["a list that starts at 7", { type: "orderedList", attrs: { id: "b_1", start: 7 }, content: [{ type: "listItem", attrs: { id: "b_2" }, content: [p("seven", "b_3")] }] }],
    ["a to-do that is done", { type: "todo", attrs: { id: "b_1", checked: true }, content: [p("done", "b_2")] }],
  ])("pastes %s as it was copied", (_what, block) => {
    const { editor: from } = mountBlocks([block, p("after", "b_end")]);
    const to = empty();
    to.view.pasteHTML(copied(from));
    expect(plain(to).slice(0, 2)).toEqual(plain(from));
    parseDoc(to.state.doc.toJSON());
  });

  it("brings an image back that is cut and pasted on the same page", async () => {
    const { source, asked } = copier(async (id) => id);
    const { editor } = mountBlocks([p("one", "b_1"), image({ alt: "Logo" }), p("two", "b_2")], { editing: { attachments: source } });
    const at = editor.state.doc.child(0).nodeSize;
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, at)));
    const html = editor.view.serializeForClipboard(editor.state.selection.content()).dom.innerHTML;
    editor.view.dispatch(editor.state.tr.deleteSelection());
    expect(files(editor)).toEqual([]);
    cursorIn(editor, "two");
    editor.view.pasteHTML(html);
    await settle();
    expect(files(editor)).toEqual(["a_one"]);
    // The server said it is this page's already.
    expect(asked).toEqual(["a_one"]);
    parseDoc(editor.state.doc.toJSON());
  });

  it("points every block that shows a pasted file at this page's own copy, asking once for each file", async () => {
    const { source, asked } = copier();
    const editor = empty(source);
    editor.view.pasteHTML(`${figure("a_one")}<ul><li><p>in a list</p>${figure("a_one")}</li></ul><div data-type="file" data-attachment="a_two" data-name="n.pdf">n.pdf</div>`);
    expect(files(editor)).toEqual(["a_one", "a_one", "a_two"]);
    await settle();
    expect(files(editor)).toEqual(["mine_a_one", "mine_a_one", "mine_a_two"]);
    expect(asked.sort()).toEqual(["a_one", "a_two"]);
  });

  it("undoes the paste in one step however late the copy came, and brings the picture back on redo", async () => {
    let answer = (_: string) => {};
    const { source } = copier(() => new Promise((resolve) => (answer = resolve)));
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    const { undoManager } = yUndoPluginKey.getState(editor.state)! as { undoManager: { undo(): unknown; redo(): unknown; stopCapturing(): void } };
    // As after the moment within which two changes are undone together.
    undoManager.stopCapturing();
    answer("mine_a_one");
    await settle();
    expect(files(editor)).toEqual(["mine_a_one"]);
    undoManager.undo();
    expect(files(editor)).toEqual([]);
    undoManager.redo();
    expect(files(editor)).toEqual(["mine_a_one"]);
  });
});

describe("negative", () => {
  it.each([
    ["an image from an address a browser wouldn't fetch over the web", '<figure data-type="image" data-url="javascript:alert(1)"></figure>'],
    ["an image from inside the page", '<figure data-type="image" data-url="data:image/png;base64,AA"></figure>'],
    ["an image by mail", '<figure data-type="image" data-url="mailto:a@example.test"></figure>'],
    ["an image of nothing", '<figure data-type="image"></figure>'],
    ["an image with a blank id", figure(" ")],
    ["a file without a name", '<div data-type="file" data-attachment="a_1"></div>'],
    ["a file without an id", '<div data-type="file" data-name="n"></div>'],
    ["a page link to nowhere", '<div data-type="page-link" data-page=" "></div>'],
    ["a card for an unsafe link", '<div data-type="link-card" data-url="javascript:alert(1)"></div>'],
    ["a mention of an unknown kind", '<span data-type="mention" data-kind="team" data-target="x"></span>'],
    ["a mention of nobody", '<span data-type="mention" data-kind="user"></span>'],
    ["another site's figure and picture", '<figure><img src="https://images.example.test/a.png"></figure>'],
  ])("leaves out %s, and keeps the words around it", (_what, html) => {
    const editor = empty();
    editor.view.pasteHTML(`<p>before</p>${html}<p>after</p>`);
    const doc = parseDoc(editor.state.doc.toJSON());
    expect(doc.textContent).toBe("beforeafter");
    const kinds: string[] = [];
    doc.descendants((n) => void kinds.push(n.type.name));
    expect(new Set(kinds)).toEqual(new Set(["paragraph", "text"]));
  });

  it.each([
    ['<ol start="0"><li><p>x</p></li></ol>'],
    ['<h2 level="9">x</h2>'],
    ['<blockquote id="12"><p>x</p></blockquote>'],
    ['<table><tbody><tr><td align="justify" header="yes">x</td></tr></tbody></table>'],
    ['<div data-type="todo" checked="maybe"><p>x</p></div>'],
    ['<figure data-type="image" data-url="https://images.example.test/a.png" url="javascript:alert(1)" attachmentid="a_1" width="wide"></figure><p>x</p>'],
    ['<p data-id="  ">x</p>'],
  ])("takes no value from another site's own HTML attributes: %s", (html) => {
    const editor = empty();
    editor.view.pasteHTML(html);
    expect(() => parseDoc(editor.state.doc.toJSON())).not.toThrow();
    expect(editor.state.doc.textContent).toBe("x");
  });

  it("says why there can be no copy, naming the file, and leaves the block as it was", async () => {
    const { source, told, asked } = copier(async () => {
      throw new NotCopied("No room.");
    });
    const editor = empty(source);
    editor.view.pasteHTML(`<div data-type="file" data-attachment="a_two" data-name="n.pdf"></div>${figure("a_one", 'data-alt="Logo"')}${figure("a_bare")}<p>x</p>`);
    await settle();
    expect(told).toEqual([
      ["n.pdf", "No room."],
      ["Logo", "No room."],
      ["", "No room."],
    ]);
    expect(files(editor)).toEqual(["a_two", "a_one", "a_bare"]);
    // Final: nothing is asked again.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(asked).toHaveLength(3);
  });

  it("asks for nothing where nothing can be pasted, or where the app can't make copies", async () => {
    const { source, asked } = copier();
    const reader = empty(source, false);
    reader.view.pasteHTML(figure("a_one"));
    const { copy: _, ...without } = source;
    const other = empty(without);
    other.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    expect(asked).toEqual([]);
    expect(files(other)).toEqual(["a_one"]);
  });

  it("asks for no copy of an image from the web, or of one that never got into the page", async () => {
    const { source, asked } = copier();
    const editor = empty(source);
    editor.view.pasteHTML('<figure data-type="image" data-url="https://images.example.test/a.png"></figure><p>x</p>');
    editor.registerPlugin(new Plugin({ key: new PluginKey("swallows"), props: { handlePaste: () => true } }));
    editor.view.pasteHTML(figure("a_one"));
    await settle();
    expect(files(editor)).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("edge cases", () => {
  it("asks again when it couldn't be said, after a while and once the browser is back online", async () => {
    let up = false;
    const { source, asked } = copier(async (id) => {
      if (!up) throw new Error("offline");
      return `mine_${id}`;
    });
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    expect(asked).toHaveLength(1);
    for (const wait of ASK_AGAIN_MS) await vi.advanceTimersByTimeAsync(wait);
    expect(asked).toHaveLength(1 + ASK_AGAIN_MS.length);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(asked).toHaveLength(1 + ASK_AGAIN_MS.length);
    expect(files(editor)).toEqual(["a_one"]);
    up = true;
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(files(editor)).toEqual(["mine_a_one"]);
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(asked).toHaveLength(2 + ASK_AGAIN_MS.length);
  });

  it("stops asking once the block is gone, or the page is closed", async () => {
    const { source, asked } = copier(async () => {
      throw new Error("offline");
    });
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.child(0).nodeSize));
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(asked).toEqual(["a_one"]);
    editor.view.pasteHTML(figure("a_two") + "<p>y</p>");
    await settle();
    expect(asked).toEqual(["a_one", "a_two"]);
    unmountAll();
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(asked).toEqual(["a_one", "a_two"]);
  });

  it("changes nothing when the answer comes after the block went, the page closed or editing ended", async () => {
    const answers: Array<(id: string) => void> = [];
    const { source } = copier(() => new Promise((resolve) => answers.push(resolve)));
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.child(0).nodeSize));
    const before = editor.state.doc;
    answers[0]!("mine");
    await settle();
    expect(editor.state.doc).toBe(before);
    editor.view.pasteHTML(figure("a_two") + "<p>y</p>");
    await settle();
    editor.setEditable(false);
    answers[1]!("mine");
    await settle();
    expect(files(editor)).toEqual(["a_two"]);
    editor.setEditable(true);
    editor.view.pasteHTML(figure("a_three") + "<p>z</p>");
    await settle();
    const dispatch = vi.spyOn(editor.view, "dispatch");
    unmountAll();
    answers[2]!("mine");
    await settle();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("follows the block through edits made while it waits, and leaves other files alone", async () => {
    const answers: Array<(id: string) => void> = [];
    const { source } = copier(() => new Promise((resolve) => answers.push(resolve)));
    const { editor } = mountBlocks([file({ attachmentId: "a_other" }), p("", "b_1")], { editing: { attachments: source } });
    cursorIn(editor, "");
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    editor.view.dispatch(editor.state.tr.insert(0, editor.schema.nodes["paragraph"]!.create()));
    answers[0]!("mine");
    await settle();
    expect(files(editor)).toEqual(["a_other", "mine"]);
  });

  /** A source that remembers what isn't done, as the app's does on the device. */
  const remembering = (source: AttachmentSource, kept: { ids: readonly string[] }): AttachmentSource => ({ ...source, unfinished: { list: () => kept.ids, add: (ids) => void (kept.ids = [...kept.ids, ...ids]), done: (id) => void (kept.ids = kept.ids.filter((other) => other !== id)) } });

  it("finishes when the page is opened again, after it was left before the answer", async () => {
    const kept = { ids: [] as readonly string[] };
    const slow = copier(() => new Promise(() => {}));
    const { editor, ydoc } = mountBlocks([p("", "b_1")], { editing: { attachments: remembering(slow.source, kept) } });
    cursorIn(editor, "");
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    expect(kept.ids).toEqual(["a_one"]);
    await settle();
    editor.destroy();
    expect(kept.ids).toEqual(["a_one"]);
    const { source, asked } = copier();
    const element = document.createElement("div");
    document.body.append(element);
    const again = mountEditor({ element, ydoc, extensions: editingExtensions({ attachments: remembering(source, kept) }) });
    await settle();
    expect(asked).toEqual(["a_one"]);
    expect(files(again)).toEqual(["mine_a_one"]);
    expect(kept.ids).toEqual([]);
    again.destroy();
  });

  it("forgets one remembered that the page no longer shows, and one there can be no copy of", async () => {
    const kept = { ids: ["a_gone", "a_one"] as readonly string[] };
    const { source, asked, told } = copier(async () => {
      throw new NotCopied("No room.");
    });
    mountBlocks([image()], { editing: { attachments: remembering(source, kept) } });
    await settle();
    expect(asked).toEqual(["a_one"]);
    expect(told).toEqual([["", "No room."]]);
    expect(kept.ids).toEqual([]);
  });

  it("waits while the page can't be edited, and goes on once it can", async () => {
    const kept = { ids: ["a_one"] as readonly string[] };
    const { source, asked } = copier();
    const { editor } = mountBlocks([image()], { editable: false, editing: { attachments: remembering(source, kept) } });
    await settle();
    expect(asked).toEqual([]);
    expect(kept.ids).toEqual(["a_one"]);
    editor.setEditable(true);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS[0]!);
    expect(files(editor)).toEqual(["mine_a_one"]);
    expect(kept.ids).toEqual([]);
  });

  it("asks again when an undo took the block away before its copy came, and a redo brings it back", async () => {
    const answers: Array<(id: string) => void> = [];
    const kept = { ids: [] as readonly string[] };
    const { source, asked } = copier(() => new Promise((resolve) => answers.push(resolve)));
    const editor = empty(remembering(source, kept));
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    const { undoManager } = yUndoPluginKey.getState(editor.state)! as { undoManager: { undo(): unknown; redo(): unknown } };
    undoManager.undo();
    answers[0]!("mine");
    await settle();
    expect([files(editor), kept.ids]).toEqual([[], []]);
    undoManager.redo();
    expect([files(editor), kept.ids]).toEqual([["a_one"], ["a_one"]]);
    await settle();
    expect(asked).toEqual(["a_one", "a_one"]);
    answers[1]!("mine");
    await settle();
    expect([files(editor), kept.ids]).toEqual([["mine"], []]);
  });

  it("does so when it was offline, and the block was away when it next asked", async () => {
    let up = false;
    const { source, asked } = copier(async (id) => {
      if (!up) throw new Error("offline");
      return `mine_${id}`;
    });
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    const { undoManager } = yUndoPluginKey.getState(editor.state)! as { undoManager: { undo(): unknown; redo(): unknown } };
    undoManager.undo();
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS[0]!);
    expect(asked).toHaveLength(1);
    up = true;
    undoManager.redo();
    await settle();
    expect(files(editor)).toEqual(["mine_a_one"]);
  });

  it("copies every one of many when the server makes only two at once, using up none of their times to ask again", async () => {
    let now = 0;
    const { source, asked } = copier(async (id) => {
      if (now >= 2) throw new CopiesBusy("busy");
      now++;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      now--;
      return `mine_${id}`;
    });
    const editor = empty(source);
    editor.view.pasteHTML(Array.from({ length: 40 }, (_, i) => figure(`a_${i}`)).join(""));
    for (let i = 0; i < 120; i++) await vi.advanceTimersByTimeAsync(BUSY_MS / 2);
    expect(files(editor)).toEqual(Array.from({ length: 40 }, (_, i) => `mine_a_${i}`));
    expect(asked.length).toBeLessThan(160);
  });

  it("asks no more after the page is closed while the server was busy", async () => {
    const { source, asked } = copier(async () => {
      throw new CopiesBusy("busy");
    });
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    unmountAll();
    await vi.advanceTimersByTimeAsync(10 * BUSY_MS);
    expect(asked).toEqual(["a_one"]);
  });

  it("points a block at nothing when the answer comes after the page was closed", async () => {
    let answer = (_: string) => {};
    const { source } = copier(() => new Promise((resolve) => (answer = resolve)));
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    // Its plugins are taken down while the editor still stands, as when they are set up anew without this one.
    editor.unregisterPlugin(attachmentsKey);
    answer("mine");
    await settle();
    expect(files(editor)).toEqual(["a_one"]);
  });

  it.each([
    ["a picture", figure("a_one"), ["a_one"]],
    ["a mention", '<p><a href="https://example.test/a">https://example.test/a</a><span data-type="mention" data-kind="user" data-target="u_1"></span></p>', []],
  ])("keeps %s copied with a lone web address, which is all the plain text says", (what, html, shown) => {
    const editor = empty();
    const text = "https://example.test/a";
    const data = { files: [], getData: (type: string) => (type === "text/plain" ? text : "") };
    const whole = what === "a picture" ? `<p><a href="${text}">${text}</a></p>${html}` : html;
    editor.view.pasteHTML(whole, { clipboardData: data } as unknown as ClipboardEvent);
    const kinds: string[] = [];
    editor.state.doc.descendants((n) => void kinds.push(n.type.name));
    expect(files(editor)).toEqual(shown);
    expect(kinds).toContain(what === "a picture" ? "image" : "mention");
    expect(editor.state.doc.textContent).toContain(text);
  });

  it("asks for four at once at most, until every one of many is done", async () => {
    let now = 0;
    let most = 0;
    const { source, asked } = copier(async (id) => {
      most = Math.max(most, ++now);
      await Promise.resolve();
      now--;
      return `mine_${id}`;
    });
    const editor = empty(source);
    editor.view.pasteHTML(Array.from({ length: 50 }, (_, i) => figure(`a_${i}`)).join(""));
    for (let i = 0; i < 20; i++) await settle();
    expect(asked).toHaveLength(50);
    expect(most).toBe(4);
    expect(files(editor)).toEqual(Array.from({ length: 50 }, (_, i) => `mine_a_${i}`));
  });

  it("asks once for a file pasted again while the first answer is awaited, and again for one pasted later", async () => {
    const answers: Array<(id: string) => void> = [];
    const { source, asked } = copier(() => new Promise((resolve) => answers.push(resolve)));
    const editor = empty(source);
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    editor.view.pasteHTML(figure("a_one") + "<p>y</p>");
    await settle();
    expect(asked).toEqual(["a_one"]);
    answers[0]!("mine");
    await settle();
    expect(files(editor)).toEqual(["mine", "mine"]);
    editor.view.pasteHTML(figure("a_one") + "<p>z</p>");
    await settle();
    expect(asked).toEqual(["a_one", "a_one"]);
  });

  it("goes on working after the editor's plugins are set up anew", async () => {
    const { source } = copier();
    const editor = empty(source);
    editor.registerPlugin(new Plugin({ key: new PluginKey("another") }));
    editor.view.pasteHTML(figure("a_one") + "<p>x</p>");
    await settle();
    expect(files(editor)).toEqual(["mine_a_one"]);
  });

  it("asks for a block dragged in from another window, not for one moved within the page", async () => {
    const { source, asked } = copier();
    const { editor } = mountBlocks([image(), p("x", "b_1")], { editing: { attachments: source } });
    const slice = editor.state.doc.slice(0, 1);
    const drop = (moved: boolean) => editor.view.someProp("handleDrop", (f) => f(editor.view, { dataTransfer: { files: [] } } as unknown as DragEvent, slice, moved));
    drop(true);
    await settle();
    expect(asked).toEqual([]);
    drop(false);
    await settle();
    expect(asked).toEqual(["a_one"]);
  });

  it("puts an image pasted in a table's cell under the table, with its copy", async () => {
    const { source } = copier();
    const cell = { type: "table", attrs: { id: "b_t" }, content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { header: false, align: null }, content: [p("cell", "b_c")] }] }] };
    const { editor } = mountBlocks([cell, p("", "b_1")], { editing: { attachments: source } });
    cursorIn(editor, "cell");
    editor.view.pasteHTML(figure("a_one"));
    await settle();
    const doc = parseDoc(editor.state.doc.toJSON());
    expect([doc.child(0).type.name, doc.child(0).textContent, doc.child(1).attrs["attachmentId"]]).toEqual(["table", "cell", "mine_a_one"]);
  });

  it("reads widths and sizes only as whole numbers it can count", () => {
    const editor = empty();
    editor.view.pasteHTML(`${figure("a_1", 'data-width="12.5"')}${figure("a_2", 'data-width="-1"')}${figure("a_3", 'data-width="99999999999999999999"')}${figure("a_4", 'data-width="0"')}<p>x</p>`);
    const widths: unknown[] = [];
    parseDoc(editor.state.doc.toJSON()).forEach((n) => void (n.type.name === "image" && widths.push(n.attrs["width"])));
    expect(widths).toEqual([null, null, null, 0]);
  });

  it("copies part of a page across blocks, a picture in the middle included", () => {
    const { editor: from } = mountBlocks([p("first words", "b_1"), image({ alt: "Logo" }), p("last words", "b_2")]);
    const end = from.state.doc.content.size;
    from.view.dispatch(from.state.tr.setSelection(TextSelection.create(from.state.doc, 7, end - 7)));
    const to = empty();
    to.view.pasteHTML(from.view.serializeForClipboard(from.state.selection.content()).dom.innerHTML);
    expect(to.state.doc.textContent).toBe("wordslast");
    expect(files(to)).toEqual(["a_one"]);
    expect(to.state.doc.child(1).attrs["alt"]).toBe("Logo");
  });
});
