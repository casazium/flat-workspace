// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diffVersion, parseDoc } from "../index.ts";
import { RefStore } from "./refs.ts";
import { CHANGE_LABELS, mountVersion, type VersionViewOptions } from "./version.ts";

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
const p = (id: string | null, ...content: object[]) => ({ type: "paragraph", attrs: { id }, content });
const text = (t: string) => ({ type: "text", text: t });
const doc = (...content: object[]) => parseDoc({ type: "doc", content });
function show(version: ReturnType<typeof doc>, current: ReturnType<typeof doc>, options: Partial<VersionViewOptions> = {}) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountVersion({ element, diff: diffVersion(version, current), ...options });
  editors.push(editor);
  return { editor, element };
}
const marked = (element: HTMLElement) => [...element.querySelectorAll<HTMLElement>("[data-since]")].map((e) => [e.dataset["since"], e.getAttribute("title"), e.textContent]);

describe("positive", () => {
  it("draws the version with each block's change marked and named", () => {
    const { element } = show(doc(p("a", text("same")), p("b", text("before")), p("c", text("gone"))), doc(p("a", text("same")), p("b", text("after")), p("d", text("new"))));
    expect(marked(element)).toEqual([
      ["changed", CHANGE_LABELS.changed, "before"],
      ["removed", CHANGE_LABELS.removed, "gone"],
      ["added", CHANGE_LABELS.added, "new"],
    ]);
    expect(element.textContent).toContain("same");
  });

  it("draws links, names, to-dos and images as the editor does", async () => {
    const refs = new RefStore();
    refs.setMembers([{ id: "u_ada", name: "Ada" }]);
    refs.setPages([{ id: "p_plan", title: "Plan", icon: null }]);
    const opened: string[] = [];
    const page = doc(
      p("a", { type: "mention", attrs: { kind: "user", targetId: "u_ada" } }),
      { type: "pageLink", attrs: { id: "l", pageId: "p_plan" } },
      { type: "todo", attrs: { id: "t", checked: true }, content: [p("t1", text("done"))] },
      { type: "image", attrs: { id: "i", attachmentId: "a_1", alt: "A cat" } },
    );
    const { element } = show(page, page, { refs, openPage: (id) => opened.push(id), attachments: { url: (id) => `/files/${id}` } });
    expect(element.querySelector('[data-type="mention"]')!.textContent).toBe("@Ada");
    element.querySelector<HTMLAnchorElement>('[data-type="page-link"] a')!.click();
    expect(opened).toEqual(["p_plan"]);
    await vi.waitFor(() => expect(element.querySelector("figure img")!.getAttribute("src")).toBe("/files/a_1"));
    expect(element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    expect(marked(element)).toEqual([]);
  });
});

describe("negative", () => {
  it("can't be written in, and offers no way to add a file", () => {
    const page = doc({ type: "image", attrs: { id: "i", attachmentId: "a_1", alt: "" } }, { type: "todo", attrs: { id: "t", checked: false }, content: [p("t1", text("do"))] });
    let uploads = 0;
    const { editor, element } = show(page, page, { attachments: { url: () => "/x", upload: () => (uploads++, Promise.reject(new Error("no"))) } });
    expect(editor.isEditable).toBe(false);
    expect(element.querySelector("[contenteditable=true]")).toBeNull();
    const box = element.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    box.click();
    expect(box.checked).toBe(false);
    expect(editor.getJSON()).toEqual(page.toJSON());
    expect(uploads).toBe(0);
  });
});

describe("edge cases", () => {
  it("draws an empty version, and a block in the page twice: where it was, and in what was made around it since", () => {
    expect(show(doc(p(null)), doc(p("a", text("new")))).element.textContent).toBe("new");
    const was = doc(p("a", text("loose")));
    const is = doc({ type: "quote", attrs: { id: "q" }, content: [p("a", text("loose"))] });
    expect(marked(show(was, is).element).map((m) => [m[0], m[2]])).toEqual([
      ["moved", "loose"],
      ["added", "loose"],
    ]);
  });
});
