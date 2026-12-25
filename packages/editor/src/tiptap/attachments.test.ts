// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonToYDoc } from "../index.ts";
import { schema } from "../index.ts";
import { ASK_AGAIN_MS, fileView, formatSize, imageView, LOOK_AGAIN_MS, insertFiles, MALWARE_FILE_TEXT, MALWARE_IMAGE_TEXT, MISSING_FILE_TEXT, uploadFromSlash, type AttachmentSource, type StoredFile } from "./attachments.ts";
import { editingExtensions } from "./editing.ts";
import { mountEditor } from "./mount.ts";
import { filterSlashItems, runSlashItem, SLASH_ITEMS, slashState } from "./slash.ts";

/**
 * Images and files in the editor (M4 PR 1; decision 0060): how attachment blocks look, where their bytes come from,
 * and uploading by paste, drop and the slash menu.
 */

const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
type Mounted = ReturnType<typeof mountEditor>;
function mount(content: object[], attachments?: AttachmentSource, partial: false | object = false): Mounted {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content }), extensions: editingExtensions({ ...(attachments === undefined ? {} : { attachments }), partial: partial as false }) });
  editors.push(editor);
  return editor;
}
const para = (id: string, text = "") => ({ type: "paragraph", attrs: { id }, ...(text === "" ? {} : { content: [{ type: "text", text }] }) });
const image = (attrs: object) => ({ type: "image", attrs: { id: "b_img", attachmentId: null, url: null, alt: "", width: null, ...attrs } });
const file = (attrs: object) => ({ type: "file", attrs: { id: "b_file", attachmentId: "a_file000000000000000", name: "notes.pdf", size: null, ...attrs } });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const blocks = (editor: Mounted) => {
  const out: string[] = [];
  editor.state.doc.forEach((node) => out.push(node.type.name === "paragraph" ? `p:${node.textContent}` : `${node.type.name}:${String(node.attrs["attachmentId"])}`));
  return out;
};

/** A source whose uploads resolve in order with ids a_up…1, a_up…2; names starting "bad" fail. */
function uploader(errors: string[] = []): AttachmentSource & { uploaded: string[] } {
  const uploaded: string[] = [];
  return {
    uploaded,
    url: (id) => `/api/attachments/${id}`,
    upload: async (f: File): Promise<StoredFile> => {
      await tick();
      if (f.name.startsWith("bad")) throw new Error(`no room for ${f.name}`);
      uploaded.push(f.name);
      return { id: `a_up00000000000000${uploaded.length}`, name: f.name, size: f.size, mediaType: f.type === "image/png" ? "image/png" : "application/octet-stream" };
    },
    onError: (message) => errors.push(message),
  };
}
const png = (name = "shot.png") => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });
const doc = (name = "report.pdf", size = 3) => new File([new Uint8Array(size)], name, { type: "application/pdf" });

describe("positive", () => {
  it("shows an uploaded image from the source's URL, without sending a referrer", () => {
    mount([image({ attachmentId: "a_img0000000000000001", alt: "A chart", width: 320 })], { url: (id) => `/api/attachments/${id}` });
    const figure = document.querySelector<HTMLElement>('[data-type="image"]')!;
    const img = figure.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/api/attachments/a_img0000000000000001");
    expect(img.alt).toBe("A chart");
    expect(img.width).toBe(320);
    expect(img.referrerPolicy).toBe("no-referrer");
    expect(figure.dataset["attachment"]).toBe("a_img0000000000000001");
    expect(figure.dataset["id"]).toBe("b_img");
  });

  it("shows an image from the web by its URL", () => {
    mount([image({ url: "https://images.example.test/a.png" })]);
    expect(document.querySelector("img")!.getAttribute("src")).toBe("https://images.example.test/a.png");
    expect(document.querySelector<HTMLElement>('[data-type="image"]')!.dataset["url"]).toBe("https://images.example.test/a.png");
  });

  it("shows an image whose URL is ready later, as a read-only link's viewer gets them", async () => {
    let ready!: (url: string) => void;
    mount([image({ attachmentId: "a_img0000000000000002" })], { url: () => new Promise((resolve) => (ready = resolve)) });
    expect(document.querySelector("img")!.getAttribute("src")).toBeNull();
    ready("blob:http://localhost/1234");
    await tick();
    expect(document.querySelector("img")!.getAttribute("src")).toBe("blob:http://localhost/1234");
  });

  it("shows a file's name and size as a download link", () => {
    mount([file({ size: 2_500_000 })], { url: (id) => `/api/attachments/${id}` });
    const a = document.querySelector<HTMLAnchorElement>("a.file-block")!;
    expect(a.getAttribute("href")).toBe("/api/attachments/a_file000000000000000");
    expect(a.download).toBe("notes.pdf");
    expect(a.querySelector(".file-name")!.textContent).toBe("notes.pdf");
    expect(a.querySelector(".file-size")!.textContent).toBe("2.4 MB");
  });

  it("uploads pasted files in order and inserts an image or a file block for each after the cursor's block", async () => {
    const source = uploader();
    const editor = mount([para("b_1", "first"), para("b_2", "second")], source);
    editor.commands.setTextSelection(3);
    const event = { clipboardData: { files: [png(), doc()] }, preventDefault: () => {} } as unknown as ClipboardEvent;
    expect(editor.view.someProp("handlePaste", (f) => f(editor.view, event, editor.state.doc.slice(0, 0)))).toBe(true);
    await tick();
    await tick();
    await tick();
    expect(source.uploaded).toEqual(["shot.png", "report.pdf"]);
    expect(blocks(editor)).toEqual(["p:first", "image:a_up000000000000001", "file:a_up000000000000002", "p:second"]);
    const img = editor.state.doc.child(1);
    expect(img.attrs).toMatchObject({ alt: "shot.png", url: null });
    expect(img.attrs["id"]).toMatch(/^b_/);
    expect(editor.state.doc.child(2).attrs).toMatchObject({ name: "report.pdf", size: 3 });
  });

  it("uploads dropped files where they were dropped", async () => {
    const source = uploader();
    const editor = mount([para("b_1", "first"), para("b_2", "second")], source);
    editor.view.posAtCoords = () => ({ pos: 10, inside: -1 });
    const event = { dataTransfer: { files: [doc()] }, preventDefault: () => {}, clientX: 0, clientY: 0 } as unknown as DragEvent;
    expect(editor.view.someProp("handleDrop", (f) => f(editor.view, event, editor.state.doc.slice(0, 0), false))).toBe(true);
    await tick();
    await tick();
    expect(blocks(editor)).toEqual(["p:first", "p:second", "file:a_up000000000000001"]);
  });

  it("lists Upload in the slash menu where files can be uploaded, and puts the files where the menu was", async () => {
    const source = uploader();
    const editor = mount([para("b_1", "first"), para("b_2", "/up"), para("b_3", "last")], source);
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 4);
    const menu = slashState(editor.state);
    expect(menu.active && menu.items.map((i) => i.id)).toEqual(["upload"]);
    expect(uploadFromSlash(editor, [png()], source)).toBe(true);
    expect(slashState(editor.state).active).toBe(false);
    await tick();
    await tick();
    expect(blocks(editor)).toEqual(["p:first", "image:a_up000000000000001", "p:", "p:last"]);
    expect(editor.state.selection.$from.parent.textContent).toBe("");
  });

  it("renders attachments through partial mounting's views too", () => {
    mount([image({ attachmentId: "a_img0000000000000003" }), file({})], { url: (id) => `/f/${id}` }, {});
    expect(document.querySelector("img")!.getAttribute("src")).toBe("/f/a_img0000000000000003");
    expect(document.querySelector("a.file-block")!.getAttribute("href")).toBe("/f/a_file000000000000000");
  });
});

describe("negative", () => {
  it("shows an image it can't load as its description, not a broken picture", async () => {
    mount([image({ attachmentId: "a_img0000000000000004", alt: "Q1 chart" })], { url: () => Promise.reject(new Error("gone")) });
    await tick();
    const figure = document.querySelector<HTMLElement>('[data-type="image"]')!;
    expect(figure.dataset["missing"]).toBe("true");
    expect(figure.querySelector("img")).toBeNull();
    expect(figure.textContent).toBe("Image unavailable: Q1 chart");
  });

  it("marks an image missing when the browser fails to load it, or when there's no source", () => {
    mount([image({ attachmentId: "a_img0000000000000005", alt: "x" }), { ...image({ id: "b_two", attachmentId: "a_img0000000000000006" }) }], { url: (id) => `/a/${id}` });
    const [first] = document.querySelectorAll<HTMLElement>('[data-type="image"]');
    first!.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(first!.dataset["missing"]).toBe("true");
    document.body.innerHTML = "";
    mount([image({ attachmentId: "a_img0000000000000007" })]);
    expect(document.querySelector<HTMLElement>('[data-type="image"]')!.textContent).toBe("Image unavailable");
  });

  it("marks a file missing whose URL can't be had, and when the source throws", async () => {
    mount([file({})], { url: () => Promise.reject(new Error("no")) });
    await tick();
    expect(document.querySelector<HTMLElement>('[data-type="file"]')!.dataset["missing"]).toBe("true");
    expect(document.querySelector("a.file-block")!.getAttribute("href")).toBeNull();
    document.body.innerHTML = "";
    mount([file({ id: "b_f2" })], {
      url: () => {
        throw new Error("boom");
      },
    });
    expect(document.querySelector<HTMLElement>('[data-type="file"]')!.dataset["missing"]).toBe("true");
  });

  it("skips and reports a file that fails to upload, and inserts the rest", async () => {
    const errors: string[] = [];
    const source = uploader(errors);
    const editor = mount([para("b_1", "first")], source);
    expect(await insertFiles(editor, [doc("bad.pdf"), doc("good.pdf")], source)).toBe(1);
    expect(errors).toEqual(["no room for bad.pdf"]);
    expect(blocks(editor)).toEqual(["p:first", "file:a_up000000000000001"]);
  });

  it("leaves pastes and drops without files, or without a way to upload, to the editor", () => {
    const viewOnly = mount([para("b_1", "x")], { url: () => "/x" });
    const withFiles = { clipboardData: { files: [png()] }, preventDefault: () => {} } as unknown as ClipboardEvent;
    expect(viewOnly.view.someProp("handlePaste", (f) => f(viewOnly.view, withFiles, viewOnly.state.doc.slice(0, 0)))).toBeFalsy();
    const editor = mount([para("b_2", "y")], uploader());
    const noFiles = { clipboardData: { files: [] }, preventDefault: () => {} } as unknown as ClipboardEvent;
    expect(editor.view.someProp("handlePaste", (f) => f(editor.view, noFiles, editor.state.doc.slice(0, 0)))).toBeFalsy();
    const drop = { dataTransfer: null, preventDefault: () => {} } as unknown as DragEvent;
    expect(editor.view.someProp("handleDrop", (f) => f(editor.view, drop, editor.state.doc.slice(0, 0), false))).toBeFalsy();
    editor.setEditable(false);
    expect(editor.view.someProp("handlePaste", (f) => f(editor.view, withFiles, editor.state.doc.slice(0, 0)))).toBeFalsy();
  });

  it("doesn't list Upload, or upload from the menu, where files can't be uploaded", () => {
    const editor = mount([para("b_1", "/up")], { url: () => "/x" });
    editor.commands.setTextSelection(4);
    const menu = slashState(editor.state);
    expect(menu.active && menu.items.map((i) => i.id)).toEqual([]);
    expect(uploadFromSlash(editor, [png()], { url: () => "/x" })).toBe(false);
    expect(filterSlashItems("").map((i) => i.id)).toEqual(SLASH_ITEMS.map((i) => i.id));
    expect(filterSlashItems("", true).map((i) => i.id)).toContain("upload");
  });

  it("does nothing from the slash menu when it isn't open, or with no files", () => {
    const source = uploader();
    const editor = mount([para("b_1", "text")], source);
    expect(uploadFromSlash(editor, [png()], source)).toBe(false);
    editor.commands.setContent("<p>/up</p>");
    editor.commands.setTextSelection(4);
    expect(uploadFromSlash(editor, [], source)).toBe(false);
    expect(slashState(editor.state).active).toBe(true);
    // Upload has no block of its own to make: the menu's file picker uploads.
    expect(runSlashItem(editor, "upload")).toBe(false);
    expect(editor.getText()).toBe("/up");
  });
});

describe("edge cases", () => {
  it("sizes files as people read them", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(1023)).toBe("1023 B");
    expect(formatSize(1024)).toBe("1 KB");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(25 * 1024 * 1024)).toBe("25 MB");
    expect(formatSize(5 * 1024 ** 4)).toBe("5120 GB");
  });

  it("keeps inserting in the right place while the page is edited during an upload", async () => {
    const source = uploader();
    const editor = mount([para("b_1", "first"), para("b_2", "second")], source);
    const done = insertFiles(editor, [doc()], source, editor.state.doc.child(0).nodeSize);
    editor.commands.insertContentAt(1, "very ");
    await done;
    expect(blocks(editor)).toEqual(["p:very first", "file:a_up000000000000001", "p:second"]);
  });

  it("stops quietly when the editor closes during an upload, and uploads nothing with no files or no way to", async () => {
    const source = uploader();
    const editor = mount([para("b_1", "first")], source);
    const done = insertFiles(editor, [doc(), doc("second.pdf")], source);
    editor.destroy();
    expect(await done).toBe(0);
    expect(await insertFiles(mount([para("b_2")], source), [], source)).toBe(0);
    expect(await insertFiles(mount([para("b_3")]), [doc()], { url: () => "" })).toBe(0);
  });

  it("re-renders an image when its attachment changes, and ignores the old one failing late", async () => {
    const pending: Array<{ resolve: (url: string) => void; reject: (error: Error) => void }> = [];
    const editor = mount([image({ attachmentId: "a_img0000000000000008" })], { url: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
    const oldImg = document.querySelector("img")!;
    editor.commands.command(({ tr }) => {
      tr.setNodeAttribute(0, "attachmentId", "a_img0000000000000009");
      return true;
    });
    const figure = document.querySelector<HTMLElement>('[data-type="image"]')!;
    expect(figure.dataset["attachment"]).toBe("a_img0000000000000009");
    pending[1]!.resolve("blob:new");
    pending[0]!.reject(new Error("old one gone"));
    oldImg.dispatchEvent(new Event("error"));
    await tick();
    expect(figure.dataset["missing"]).toBeUndefined();
    expect(document.querySelector("img")!.getAttribute("src")).toBe("blob:new");
  });

  it("keeps a file view across unrelated edits, and shows a file of no known size without one", () => {
    const editor = mount([file({ size: null }), para("b_p", "x")], { url: (id) => `/a/${id}` });
    const before = document.querySelector("a.file-block");
    expect(before!.querySelector(".file-size")).toBeNull();
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "y");
    expect(document.querySelector("a.file-block")).toBe(before);
    editor.commands.command(({ tr }) => {
      tr.setNodeAttribute(0, "name", "renamed.pdf");
      return true;
    });
    expect(document.querySelector(".file-name")!.textContent).toBe("renamed.pdf");
  });
});

/** Attachments the server found malware in (M7 PR 6c): the views ask the source, and say so instead of the file. */
const asked: string[] = [];
const stating = (malware: boolean | "fail", url: AttachmentSource["url"] = (id) => `/a/${id}`): AttachmentSource => ({
  url,
  state: async (id) => {
    asked.push(id);
    if (malware === "fail") throw new Error("offline");
    return { malware };
  },
});

describe("positive, malware (M7 PR 6c)", () => {
  it("says an image that fails to load was found to hold malware, when the source says so", async () => {
    asked.length = 0;
    mount([image({ attachmentId: "a_img0000000000000101", alt: "chart" })], stating(true));
    const figure = document.querySelector<HTMLElement>('[data-type="image"]')!;
    // Nothing is asked while the image loads.
    expect(asked).toEqual([]);
    figure.querySelector("img")!.dispatchEvent(new Event("error"));
    await tick();
    expect(asked).toEqual(["a_img0000000000000101"]);
    expect(figure.dataset["malware"]).toBe("true");
    expect(figure.textContent).toBe(MALWARE_IMAGE_TEXT);
  });

  it("asks about a file at once, and takes away its download link when it holds malware", async () => {
    asked.length = 0;
    mount([file({ attachmentId: "a_file00000000000102" })], stating(true));
    await tick();
    const block = document.querySelector<HTMLElement>('[data-type="file"]')!;
    const a = block.querySelector("a.file-block")!;
    expect(asked).toEqual(["a_file00000000000102"]);
    expect(block.dataset["malware"]).toBe("true");
    expect(a.getAttribute("href")).toBeNull();
    expect(a.hasAttribute("download")).toBe(false);
    expect(a.querySelector(".file-malware")!.textContent).toBe(MALWARE_FILE_TEXT);
    expect(a.querySelector(".file-name")!.textContent).toBe("notes.pdf");
  });

  it("shows a clean file as before, and an image that fails without malware as unavailable", async () => {
    mount([file({ attachmentId: "a_file00000000000103" }), image({ id: "b_i2", attachmentId: "a_img0000000000000104", alt: "x" })], stating(false));
    await tick();
    const block = document.querySelector<HTMLElement>('[data-type="file"]')!;
    expect(block.dataset["malware"]).toBeUndefined();
    expect(block.querySelector("a")!.getAttribute("href")).toBe("/a/a_file00000000000103");
    const figure = document.querySelector<HTMLElement>('[data-type="image"]')!;
    figure.querySelector("img")!.dispatchEvent(new Event("error"));
    await tick();
    expect(figure.dataset["malware"]).toBeUndefined();
    expect(figure.textContent).toBe("Image unavailable: x");
  });
});

describe("negative, malware (M7 PR 6c)", () => {
  it("says nothing more when the source can't tell, or has no way to ask", async () => {
    mount([file({ attachmentId: "a_file00000000000105" }), image({ id: "b_i3", attachmentId: "a_img0000000000000106", alt: "y" })], stating("fail", () => Promise.reject(new Error("403"))));
    await tick();
    await tick();
    expect(document.querySelector<HTMLElement>('[data-type="file"]')!.dataset["malware"]).toBeUndefined();
    expect(document.querySelector<HTMLElement>('[data-type="image"]')!.textContent).toBe("Image unavailable: y");
    document.body.innerHTML = "";
    mount([file({ id: "b_f9", attachmentId: "a_file00000000000107" })], { url: (id) => `/a/${id}` });
    await tick();
    expect(document.querySelector<HTMLElement>('[data-type="file"]')!.dataset["malware"]).toBeUndefined();
  });

  it("doesn't ask about an image from the web, which isn't an attachment", async () => {
    asked.length = 0;
    mount([image({ url: "https://example.test/x.png" })], stating(true));
    document.querySelector("img")!.dispatchEvent(new Event("error"));
    await tick();
    expect(asked).toEqual([]);
    expect(document.querySelector<HTMLElement>('[data-type="image"]')!.dataset["malware"]).toBeUndefined();
  });
});

describe("edge cases, malware (M7 PR 6c)", () => {
  it("keeps a file found infected without its link when its URL arrives after the answer", async () => {
    let giveUrl: (u: string) => void = () => {};
    const source: AttachmentSource = { url: () => new Promise((r) => (giveUrl = r)), state: async () => ({ malware: true }) };
    mount([file({ attachmentId: "a_file00000000000110" })], source);
    await tick();
    giveUrl("blob:late");
    await tick();
    const block = document.querySelector<HTMLElement>('[data-type="file"]')!;
    expect(block.dataset["malware"]).toBe("true");
    expect(block.querySelector("a")!.getAttribute("href")).toBeNull();
  });

  it("ignores an answer that arrives after the block has changed to another file", async () => {
    let answer: (v: { malware: boolean }) => void = () => {};
    const source: AttachmentSource = { url: (id) => `/a/${id}`, state: () => new Promise((r) => (answer = r)) };
    const editor = mount([file({ attachmentId: "a_file00000000000108" })], source);
    const first = answer;
    editor.commands.command(({ tr }) => {
      tr.setNodeMarkup(0, undefined, { ...editor.state.doc.firstChild!.attrs, attachmentId: "a_file00000000000109", name: "other.pdf" });
      return true;
    });
    first({ malware: true });
    await tick();
    const block = document.querySelector<HTMLElement>('[data-type="file"]')!;
    expect(block.dataset["malware"]).toBeUndefined();
    expect(block.querySelector("a")!.getAttribute("href")).toBe("/a/a_file00000000000109");
  });
});

/** A file the server no longer has, or won't show this reader (decision 0151). */
const missing = (url: AttachmentSource["url"] = (id) => `/a/${id}`): AttachmentSource => ({ url, state: async () => ({ malware: false, missing: true }) });
const block = () => document.querySelector<HTMLElement>('[data-type="file"]')!;

describe("positive, missing files (decision 0151)", () => {
  it("says a file isn't available, keeps its name, and takes away its link", async () => {
    mount([file({ attachmentId: "a_file00000000000201" })], missing());
    expect(block().querySelector("a")!.getAttribute("href")).toBe("/a/a_file00000000000201");
    await tick();
    const a = block().querySelector("a.file-block")!;
    expect(block().dataset["missing"]).toBe("true");
    expect(block().dataset["malware"]).toBeUndefined();
    expect([a.getAttribute("href"), a.hasAttribute("download")]).toEqual([null, false]);
    expect(a.querySelector(".file-missing")!.textContent).toBe(MISSING_FILE_TEXT);
    expect(a.querySelector(".file-name")!.textContent).toBe("notes.pdf");
  });
});

describe("negative, missing files (decision 0151)", () => {
  it("says nothing when the source can't tell, as when offline or when the server fails", async () => {
    mount([file({ attachmentId: "a_file00000000000202" })], stating("fail"));
    await tick();
    expect(block().dataset["missing"]).toBeUndefined();
    expect(block().querySelector("a")!.getAttribute("href")).toBe("/a/a_file00000000000202");
    expect(block().textContent).not.toContain(MISSING_FILE_TEXT);
  });
});

describe("edge cases, missing files (decision 0151)", () => {
  it("keeps the link away when the URL comes after the answer, and says malware when both are true", async () => {
    let giveUrl: (u: string) => void = () => {};
    mount([file({ attachmentId: "a_file00000000000203" })], missing(() => new Promise((r) => (giveUrl = r))));
    await tick();
    giveUrl("blob:late");
    await tick();
    expect(block().querySelector("a")!.getAttribute("href")).toBeNull();
    document.body.innerHTML = "";
    mount([file({ id: "b_f204", attachmentId: "a_file00000000000204" })], { url: () => "/a", state: async () => ({ malware: true, missing: true }) });
    await tick();
    expect(block().dataset["missing"]).toBeUndefined();
    expect(block().textContent).toContain(MALWARE_FILE_TEXT);
  });

  it("leaves an image that is missing saying it is unavailable, with its description", async () => {
    mount([image({ attachmentId: "a_img0000000000000205", alt: "chart" })], missing());
    document.querySelector("img")!.dispatchEvent(new Event("error"));
    await tick();
    expect(document.querySelector<HTMLElement>('[data-type="image"]')!.textContent).toBe("Image unavailable: chart");
  });

  it("asks again for a missing file, and gives its link back once it is there, as after an import", async () => {
    vi.useFakeTimers();
    try {
      const answers = [{ malware: false, missing: true }, "offline", { malware: false, missing: false }, { malware: false, missing: false }] as const;
      let n = 0;
      const source: AttachmentSource = { url: (id) => `/a/${id}`, state: async () => { const a = answers[n++]!; if (a === "offline") throw new Error(a); return a; } };
      mount([file({ attachmentId: "a_file00000000000206" })], source);
      await vi.advanceTimersByTimeAsync(0);
      expect(block().textContent).toContain(MISSING_FILE_TEXT);
      await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS[0]!);
      expect(block().textContent).toContain(MISSING_FILE_TEXT);
      await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS[1]!);
      expect(block().dataset["missing"]).toBeUndefined();
      expect(block().textContent).not.toContain(MISSING_FILE_TEXT);
      const a = block().querySelector("a")!;
      expect([a.getAttribute("href"), a.download]).toEqual(["/a/a_file00000000000206", "notes.pdf"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops asking after the last time, and once the block is gone", async () => {
    vi.useFakeTimers();
    try {
      let asks = 0;
      const source: AttachmentSource = { url: () => "/a", state: async () => (asks++, { malware: false, missing: true }) };
      mount([file({ attachmentId: "a_file00000000000207" })], source);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(asks).toBe(1 + ASK_AGAIN_MS.length);
      expect(block().textContent).toContain(MISSING_FILE_TEXT);
      document.body.innerHTML = "";
      asks = 0;
      const editor = mount([file({ id: "b_f208", attachmentId: "a_file00000000000208" })], source);
      await vi.advanceTimersByTimeAsync(0);
      editor.destroy();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(asks).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A view on its own, with time passing only when told; what the source answers is `now.answer`. */
type Answer = { malware: boolean; missing?: boolean } | "fails";
const THERE: Answer = { malware: false, missing: false };
const GONE: Answer = { malware: false, missing: true };
function alone(kind: "file" | "image", first: Answer, id = "a_alone0000000000000001") {
  const now = { answer: first, asks: 0 };
  const source: AttachmentSource = { url: (a) => `/a/${a}`, state: async () => (now.asks++, now.answer === "fails" ? Promise.reject(new Error("offline")) : now.answer) };
  const attrs = kind === "file" ? { id: "b", attachmentId: id, name: "n.pdf", size: 3 } : { id: "b", attachmentId: id, url: null, alt: "chart" };
  const view = (kind === "file" ? fileView : imageView)(schema.nodes[kind]!.create(attrs), source);
  const dom = view.dom as HTMLElement;
  return { now, view, dom, source, fail: () => dom.querySelector("img")!.dispatchEvent(new Event("error")), wait: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}
const ALL = ASK_AGAIN_MS.reduce((n, ms) => n + ms, 0);
const seen = (state: "visible" | "hidden") => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("positive, asking again (decision 0151)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => (vi.useRealTimers(), vi.restoreAllMocks()));

  it("shows an image once it is there, whether it was missing or only failed to load", async () => {
    for (const answer of [GONE, THERE, "fails"] as const) {
      const v = alone("image", answer);
      v.fail();
      await v.wait(0);
      expect(v.dom.textContent).toBe("Image unavailable: chart");
      v.now.answer = THERE;
      await v.wait(ALL);
      expect(v.dom.querySelector("img")!.getAttribute("src"), JSON.stringify(answer)).toBe("/a/a_alone0000000000000001");
      expect(v.dom.dataset["missing"]).toBeUndefined();
    }
  });

  it("shows an image that was missing as soon as it is found", async () => {
    const v = alone("image", GONE);
    v.fail();
    await v.wait(0);
    v.now.answer = THERE;
    await v.wait(ASK_AGAIN_MS[0]!);
    expect(v.dom.querySelector("img")).not.toBeNull();
  });

  it("asks once more when the browser is back online or its tab is looked at, however late", async () => {
    for (const wake of [() => window.dispatchEvent(new Event("online")), () => seen("visible")]) {
      const v = alone("file", GONE);
      await v.wait(3_600_000);
      expect(v.dom.textContent).toContain(MISSING_FILE_TEXT);
      v.now.answer = THERE;
      wake();
      await v.wait(0);
      expect(v.dom.textContent).not.toContain(MISSING_FILE_TEXT);
      expect(v.dom.querySelector("a")!.getAttribute("href")).toBe("/a/a_alone0000000000000001");
    }
  });
});

describe("negative, asking again (decision 0151)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => (vi.useRealTimers(), vi.restoreAllMocks()));

  it("never shows a file or image found to hold malware, nor asks for it again", async () => {
    for (const kind of ["file", "image"] as const) {
      const v = alone(kind, { malware: true, missing: false });
      if (kind === "image") v.fail();
      await v.wait(3_600_000);
      window.dispatchEvent(new Event("online"));
      await v.wait(0);
      expect(v.now.asks, kind).toBe(1);
      expect(v.dom.querySelector("a[href], img")).toBeNull();
    }
  });

  it("gives up on an image that never loads though it is there, and doesn't ask for one from the web", async () => {
    const v = alone("image", THERE);
    let drawn = 0;
    for (let i = 0; i < 20; i++) {
      if (v.dom.querySelector("img") !== null) (drawn++, v.fail());
      await v.wait(60_000);
    }
    expect(drawn).toBe(1 + ASK_AGAIN_MS.length);
    const asked = vi.fn(async () => ({ malware: false }));
    const web = imageView(schema.nodes["image"]!.create({ id: "w", attachmentId: null, url: "https://x.test/a.png", alt: "" }), { url: () => "", state: asked });
    (web.dom as HTMLElement).querySelector("img")!.dispatchEvent(new Event("error"));
    await v.wait(3_600_000);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("edge cases, asking again (decision 0151)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => (vi.useRealTimers(), vi.restoreAllMocks()));

  it("asks at most once a minute as someone goes between tabs, and never for a hidden one", async () => {
    const v = alone("file", GONE);
    await v.wait(3_600_000);
    v.now.asks = 0;
    seen("hidden");
    await v.wait(0);
    expect(v.now.asks).toBe(0);
    for (let i = 0; i < 50; i++) (seen("visible"), await v.wait(10));
    expect(v.now.asks).toBe(1);
    await v.wait(LOOK_AGAIN_MS);
    seen("visible");
    await v.wait(0);
    expect(v.now.asks).toBe(2);
  });

  it("does nothing for a view that is gone, by any way of waking, or in the middle of asking", async () => {
    for (const kind of ["file", "image"] as const) {
      const v = alone(kind, GONE);
      if (kind === "image") v.fail();
      await v.wait(0);
      const html = v.dom.innerHTML;
      v.now.asks = 0;
      v.now.answer = THERE;
      v.view.destroy!();
      window.dispatchEvent(new Event("online"));
      seen("visible");
      await v.wait(3_600_000);
      expect([v.now.asks, v.dom.innerHTML], kind).toEqual([0, html]);
      const mid = alone(kind, GONE, "a_alone0000000000000002");
      if (kind === "image") mid.fail();
      mid.view.destroy!();
      await mid.wait(3_600_000);
      expect(mid.now.asks, kind).toBe(1);
    }
  });

  it("leaves no listener behind, however often it asks and whatever it shows next", async () => {
    let listening = 0;
    for (const on of [window, document] as EventTarget[]) {
      const [add, remove] = [on.addEventListener.bind(on), on.removeEventListener.bind(on)];
      const held = new Set<unknown>();
      vi.spyOn(on, "addEventListener").mockImplementation((type, fn, o) => (held.has(fn) || (held.add(fn), listening++), add(type, fn, o)));
      vi.spyOn(on, "removeEventListener").mockImplementation((type, fn, o) => (held.delete(fn) && listening--, remove(type, fn, o)));
    }
    const v = alone("file", GONE);
    await v.wait(3_600_000);
    expect(listening).toBe(2);
    v.view.destroy!();
    expect(listening).toBe(0);
  });

  it("starts afresh when the block shows another attachment, and forgets the first", async () => {
    for (const kind of ["file", "image"] as const) {
      const v = alone(kind, GONE);
      if (kind === "image") v.fail();
      await v.wait(3_600_000);
      const attrs = kind === "file" ? { id: "b", attachmentId: "a_other000000000000001", name: "o.pdf", size: 3 } : { id: "b", attachmentId: "a_other000000000000001", url: null, alt: "other" };
      v.view.update!(schema.nodes[kind]!.create(attrs), [], null as never);
      if (kind === "image") v.fail();
      await v.wait(0);
      v.now.asks = 0;
      await v.wait(ASK_AGAIN_MS[0]!);
      expect(v.now.asks, kind).toBe(1);
    }
  });

  it("says a file is missing at once when it is drawn again, and takes it back if the server now has it", async () => {
    const v = alone("file", GONE);
    await v.wait(0);
    const again = fileView(schema.nodes["file"]!.create({ id: "c", attachmentId: "a_alone0000000000000001", name: "n.pdf", size: 3 }), v.source);
    expect((again.dom as HTMLElement).textContent).toContain(MISSING_FILE_TEXT);
    await v.wait(0);
    v.now.answer = THERE;
    window.dispatchEvent(new Event("online"));
    await v.wait(0);
    expect((again.dom as HTMLElement).textContent).not.toContain(MISSING_FILE_TEXT);
    // Another source, as another page's or a link's, isn't told what this one heard.
    expect((alone("file", THERE).dom).textContent).not.toContain(MISSING_FILE_TEXT);
  });
});
