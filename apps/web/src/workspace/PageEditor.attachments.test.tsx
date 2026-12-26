// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NotCopied, type AttachmentSource, type StoredFile } from "@workspace/editor/tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { PageEditor } from "./PageEditor.tsx";
import { fakeConnector, typeInto } from "./testing.ts";

/** Images and files on a page (M4 PR 1; decision 0060): the slash menu's Upload, and what a failed upload says. */

afterEach(cleanup);

type Mounted = { commands: { setTextSelection: (pos: number) => boolean }; state: { doc: { child: (i: number) => { type: { name: string }; attrs: Record<string, unknown>; nodeSize: number }; childCount: number } } };
const editorOf = () => (document.querySelector(".editor .ProseMirror") as unknown as { editor: Mounted }).editor;
const png = (name = "shot.png") => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });
const stored = (name: string): StoredFile => ({ id: "a_page0000000000000001", name, size: 4, mediaType: "image/png" });

/** A page holding "/up", open and saved, with the cursor after it so the slash menu is showing. */
function openWithSlash(attachments: AttachmentSource) {
  const { connect, made } = fakeConnector();
  const view = render(<PageEditor pageId="p_files" connect={connect} attachments={attachments} />);
  typeInto(made[0]!.doc, "/up");
  act(() => made[0]!.set("open", true));
  act(() => void editorOf().commands.setTextSelection(4));
  return { made, view };
}
const pick = (files: File[]) => {
  const input = document.querySelector<HTMLInputElement>('.file-picker input[type="file"]')!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  act(() => void fireEvent.change(input));
};

describe("positive", () => {
  it("uploads files picked from the slash menu and shows them where the menu was", async () => {
    const uploaded: string[] = [];
    const source: AttachmentSource = {
      url: (id) => `/api/attachments/${id}`,
      upload: async (file) => (uploaded.push(file.name), stored(file.name)),
    };
    openWithSlash(source);
    expect(screen.getAllByRole("option").map((o) => o.querySelector("strong")!.textContent)).toEqual(["Upload"]);
    act(() => void fireEvent.click(screen.getByRole("option")));
    expect(screen.getByLabelText("Files to add")).not.toBeNull();
    pick([png()]);
    await waitFor(() => expect(document.querySelector('[data-type="image"] img')?.getAttribute("src")).toBe("/api/attachments/a_page0000000000000001"));
    expect(uploaded).toEqual(["shot.png"]);
    expect(editorOf().state.doc.child(0).type.name).toBe("image");
    expect(document.querySelector(".file-picker")).toBeNull();
  });
});

describe("negative", () => {
  it("says which file failed and why, until dismissed, and tells the app too", async () => {
    const told: string[] = [];
    openWithSlash({
      url: () => "",
      upload: async () => {
        throw new Error("This workspace's storage is full.");
      },
      onError: (message) => told.push(message),
    });
    act(() => void fireEvent.click(screen.getByRole("option")));
    pick([png("big.png")]);
    const alert = await screen.findByText(/storage is full/);
    expect(alert.textContent).toContain("big.png: This workspace's storage is full.");
    expect(told).toEqual(["This workspace's storage is full."]);
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Dismiss" })));
    expect(screen.queryByText(/storage is full/)).toBeNull();
  });

  it("offers no Upload where files can only be read, as for a link's viewer", () => {
    openWithSlash({ url: () => "" });
    expect(screen.queryAllByRole("option").map((o) => o.querySelector("strong")!.textContent)).toEqual([]);
  });
});

describe("edge cases", () => {
  it("keeps the editor when the app passes a new source object, and uploads through the latest one", async () => {
    const { connect, made } = fakeConnector();
    const used: string[] = [];
    const source = (name: string): AttachmentSource => ({ url: () => "", upload: async (file) => (used.push(name), stored(file.name)) });
    const view = render(<PageEditor pageId="p_files" connect={connect} attachments={source("first")} />);
    typeInto(made[0]!.doc, "/up");
    act(() => made[0]!.set("open", true));
    const before = editorOf();
    view.rerender(<PageEditor pageId="p_files" connect={connect} attachments={source("second")} />);
    expect(made).toHaveLength(1);
    expect(editorOf()).toBe(before);
    act(() => void editorOf().commands.setTextSelection(4));
    act(() => void fireEvent.click(screen.getByRole("option")));
    pick([png()]);
    await waitFor(() => expect(used).toEqual(["second"]));
  });

  it("does nothing when the picker is closed without files, and Cancel closes it", () => {
    openWithSlash({ url: () => "", upload: async (file) => stored(file.name) });
    act(() => void fireEvent.click(screen.getByRole("option")));
    pick([]);
    expect(document.querySelector(".file-picker")).not.toBeNull();
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(document.querySelector(".file-picker")).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });
});

/** A pasted image is given a copy of its file that belongs to the page (decision 0160). */
const paste = (html: string) => act(() => void (editorOf() as unknown as { view: { pasteHTML: (html: string) => boolean } }).view.pasteHTML(html));
const PASTED = '<figure data-type="image" data-attachment="a_theirs" data-alt="Logo"></figure>';
const shown = () => document.querySelector<HTMLElement>('[data-type="image"]')?.dataset["attachment"];
function openPage(attachments: AttachmentSource) {
  const { connect, made } = fakeConnector();
  const page = (source: AttachmentSource) => <PageEditor pageId="p_files" connect={connect} attachments={source} />;
  const view = render(page(attachments));
  act(() => made[0]!.set("open", true));
  return { made, change: (source: AttachmentSource) => view.rerender(page(source)) };
}

describe("positive, pasted images (decision 0160)", () => {
  it("shows the page's own copy of an image pasted on it", async () => {
    openPage({ url: (id) => `/api/attachments/${id}`, copy: async (id) => `mine_${id}` });
    paste(PASTED);
    await waitFor(() => expect(shown()).toBe("mine_a_theirs"));
    expect(document.querySelector('[data-type="image"] img')!.getAttribute("src")).toBe("/api/attachments/mine_a_theirs");
  });
});

describe("negative, pasted images (decision 0160)", () => {
  it("says why there can be no copy, naming the image when it has words", async () => {
    openPage({ url: () => "", copy: () => Promise.reject(new NotCopied("No room.")) });
    paste(PASTED);
    expect((await screen.findByText(/No room/)).textContent).toContain("Logo: No room.");
    expect(shown()).toBe("a_theirs");
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Dismiss" })));
    act(() => void editorOf().commands.setTextSelection(1));
    paste('<figure data-type="image" data-attachment="a_bare"></figure>');
    expect((await screen.findByText(/No room/)).textContent).toMatch(/^No room\./);
  });
});

describe("edge cases, pasted images (decision 0160)", () => {
  it("asks through the latest source the app passed, without opening the page again", async () => {
    const used: string[] = [];
    const source = (name: string): AttachmentSource => ({ url: () => "", copy: async (id) => (used.push(name), `${name}_${id}`) });
    const { made, change } = openPage(source("first"));
    const before = editorOf();
    change(source("second"));
    expect([made.length, editorOf() === before]).toEqual([1, true]);
    paste(PASTED);
    await waitFor(() => expect(shown()).toBe("second_a_theirs"));
    expect(used).toEqual(["second"]);
  });

  it("remembers what isn't copied yet until it is, through the app's source", async () => {
    const kept: string[][] = [];
    let answer = (_: string) => {};
    openPage({ url: () => "", copy: () => new Promise((resolve) => (answer = resolve)), unfinished: { list: () => [], add: (ids) => void kept.push([...ids]), done: (id) => void kept.push(["done", id]) } });
    paste(PASTED);
    expect(kept).toEqual([["a_theirs"]]);
    // Asked once the image is in the page.
    await act(async () => {});
    await act(async () => answer("mine"));
    await waitFor(() => expect(shown()).toBe("mine"));
    expect(kept).toEqual([["a_theirs"], ["done", "a_theirs"]]);
  });
});
