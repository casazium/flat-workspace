// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { jsonToYDoc } from "../index.ts";
import { editingExtensions } from "./editing.ts";
import { mountEditor } from "./mount.ts";
import { RefStore } from "./refs.ts";

const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
function mount(content: object[], refs = new RefStore(), opened: string[] = []) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content }), extensions: editingExtensions({ refs, openPage: (id) => opened.push(id) }) });
  editors.push(editor);
  return editor;
}
const mention = (kind: string, targetId: string) => ({ type: "paragraph", attrs: { id: `b_${kind}` }, content: [{ type: "text", text: "see " }, { type: "mention", attrs: { kind, targetId } }] });

describe("positive", () => {
  it("shows a page link with the page's icon and title, and opens the page on click", () => {
    const refs = new RefStore();
    refs.setPages([{ id: "p_plan", title: "Plan", icon: "🗺️" }]);
    const opened: string[] = [];
    mount([{ type: "pageLink", attrs: { id: "b_l", pageId: "p_plan" } }], refs, opened);
    const link = document.querySelector<HTMLAnchorElement>('[data-type="page-link"] a')!;
    expect(link.textContent).toBe("🗺️Plan");
    expect(link.getAttribute("href")).toBe("/p/p_plan");
    link.click();
    expect(opened).toEqual(["p_plan"]);
  });

  it("shows mentions of people, pages and dates by name, and follows renames", () => {
    const refs = new RefStore();
    refs.setMembers([{ id: "u_ada", name: "Ada" }]);
    refs.setPages([{ id: "p_plan", title: "Plan", icon: null }]);
    mount([mention("user", "u_ada"), mention("page", "p_plan"), mention("date", "2026-11-26")], refs);
    const texts = () => [...document.querySelectorAll('[data-type="mention"]')].map((m) => m.textContent);
    expect(texts()).toEqual(["@Ada", "📄 Plan", expect.stringContaining("2026")]);
    refs.setMembers([{ id: "u_ada", name: "Ada L." }]);
    refs.setPages([{ id: "p_plan", title: "Roadmap", icon: "🗺️" }]);
    expect(texts().slice(0, 2)).toEqual(["@Ada L.", "🗺️ Roadmap"]);
  });

  it("shows an existing mention of a member a new mention can't pick by name, and follows a link to an account", () => {
    const refs = new RefStore();
    refs.setMembers([{ id: "m_old", name: "Old Cy", pickable: false }]);
    mount([mention("user", "m_old")], refs);
    const text = () => document.querySelector('[data-type="mention"]')!.textContent;
    expect(text()).toBe("@Old Cy");
    refs.setMembers([{ id: "m_old", name: "Cyrus Ng", pickable: false }]);
    expect(text()).toBe("@Cyrus Ng");
  });

  it("shows a link card with its host, opening in a new tab with no referrer", () => {
    mount([{ type: "linkCard", attrs: { id: "b_c", url: "https://docs.example.test/guide?x=1", title: null } }]);
    const a = document.querySelector<HTMLAnchorElement>("a.link-card")!;
    expect(a.querySelector("strong")!.textContent).toBe("docs.example.test");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(a.target).toBe("_blank");
    expect(a.referrerPolicy).toBe("no-referrer");
  });
});

describe("negative", () => {
  it("says when a linked page or mentioned person isn't known, without hiding the block", () => {
    mount([{ type: "pageLink", attrs: { id: "b_l", pageId: "p_gone" } }, mention("user", "u_gone")]);
    expect(document.querySelector('[data-type="page-link"] a')!.className).toBe("page-link missing");
    expect(document.querySelector('[data-type="page-link"]')!.textContent).toContain("Page unavailable");
    expect(document.querySelector('[data-type="mention"]')!.textContent).toBe("@Someone");
    expect(document.querySelector('[data-type="mention"]')!.className).toBe("mention missing");
  });

  it("never turns a title or name into markup", () => {
    const refs = new RefStore();
    refs.setPages([{ id: "p_x", title: '<img src=x onerror="alert(1)">', icon: null }]);
    refs.setMembers([{ id: "u_x", name: "<b>bold</b>" }]);
    mount([{ type: "pageLink", attrs: { id: "b_l", pageId: "p_x" } }, mention("user", "u_x")], refs);
    expect(document.querySelector(".editor img, [data-type='page-link'] img")).toBeNull();
    expect(document.querySelector('[data-type="mention"] b')).toBeNull();
    expect(document.querySelector('[data-type="mention"]')!.textContent).toBe("@<b>bold</b>");
  });
});

describe("edge cases", () => {
  it("shows a link card's title when it has one, and a mailto link as it is", () => {
    mount([{ type: "linkCard", attrs: { id: "b_1", url: "https://e.test", title: "Guide" } }, { type: "linkCard", attrs: { id: "b_2", url: "mailto:a@b.test", title: null } }]);
    const titles = [...document.querySelectorAll("a.link-card strong")].map((s) => s.textContent);
    expect(titles).toEqual(["Guide", "mailto:a@b.test"]);
  });

  it("re-renders a changed link and stops listening once destroyed", () => {
    const refs = new RefStore();
    const editor = mount([{ type: "pageLink", attrs: { id: "b_l", pageId: "p_a" } }, { type: "linkCard", attrs: { id: "b_c", url: "https://a.test", title: null } }], refs);
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "pageId", "p_b"));
    expect(document.querySelector('[data-type="page-link"]')!.getAttribute("data-page")).toBe("p_b");
    const cardPos = editor.state.doc.child(0).nodeSize;
    editor.view.dispatch(editor.state.tr.setNodeAttribute(cardPos, "title", "A site"));
    expect(document.querySelector("a.link-card strong")!.textContent).toBe("A site");
    editor.destroy();
    editors.splice(0);
    expect(() => refs.setPages([{ id: "p_b", title: "B", icon: null }])).not.toThrow();
  });
});
