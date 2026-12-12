// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { jsonToYDoc, yDocToDoc } from "../index.ts";
import { editingExtensions } from "./editing.ts";
import { insertMention, mentionState, setMention, suggestMentions } from "./mentions.ts";
import { mountEditor } from "./mount.ts";
import { RefStore } from "./refs.ts";
import { press, typeText } from "./testing.ts";

const NOW = new Date(2026, 10, 26, 12, 0);
const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
function store() {
  const refs = new RefStore();
  refs.setMembers([{ id: "u_ada", name: "Ada Lovelace" }, { id: "u_grace", name: "Grace Hopper" }]);
  refs.setPages([{ id: "p_plan", title: "Launch plan", icon: null }, { id: "p_blank", title: "", icon: null }]);
  return refs;
}
function mount(content: object[] = [{ type: "paragraph", attrs: { id: "b_p" } }]) {
  const element = document.createElement("div");
  document.body.append(element);
  const ydoc = jsonToYDoc({ type: "doc", content });
  const editor = mountEditor({ element, ydoc, extensions: editingExtensions({ refs: store(), now: () => NOW }) });
  editors.push(editor);
  editor.commands.setTextSelection(1);
  return { editor, ydoc };
}

describe("positive", () => {
  it("suggests people, then pages, then dates", () => {
    expect(suggestMentions("", store(), NOW).map((i) => i.label)).toEqual(["Ada Lovelace", "Grace Hopper", "Launch plan", "Untitled", "Today", "Tomorrow", "Yesterday"]);
    expect(suggestMentions("la", store(), NOW).map((i) => `${i.kind}:${i.targetId}`)).toEqual(["user:u_ada", "page:p_plan"]);
    expect(suggestMentions("tom", store(), NOW)).toEqual([{ kind: "date", targetId: "2026-11-27", label: "Tomorrow" }]);
  });

  it("opens on @, picks with the keyboard, and stores a valid mention followed by a space", () => {
    const { editor, ydoc } = mount();
    typeText(editor, "Ask @gr");
    const menu = mentionState(editor.state);
    expect(menu.active && menu.items.map((i) => i.label)).toEqual(["Grace Hopper"]);
    press(editor, "Enter");
    const para = yDocToDoc(ydoc).firstChild!;
    expect(para.child(1).type.name).toBe("mention");
    expect(para.child(1).attrs).toEqual({ kind: "user", targetId: "u_grace" });
    expect(para.textContent).toBe("Ask  ");
    expect(mentionState(editor.state).active).toBe(false);
  });
});

describe("mentions picked", () => {
  it("are told of once each, after they're in the page, and not when there's nothing to pick", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const told: string[] = [];
    const editor = mountEditor({
      element,
      ydoc: jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_p" } }] }),
      extensions: editingExtensions({ refs: store(), now: () => NOW, onMention: (item) => told.push(`${item.kind} ${item.targetId} ${editor.state.doc.firstChild!.childCount}`) }),
    });
    editors.push(editor);
    editor.commands.setTextSelection(1);
    typeText(editor, "@gr");
    press(editor, "Enter");
    expect(told).toEqual(["user u_grace 2"]);
    expect(insertMention(editor, { kind: "user", targetId: "u_ada", label: "Ada" })).toBe(false);
    expect(told).toHaveLength(1);
  });
});

describe("negative", () => {
  it("never suggests a member a new mention can't pick, whatever the query", () => {
    const refs = store();
    refs.setMembers([...refs.allMembers(), { id: "m_old", name: "Ada Old", pickable: false }]);
    for (const q of ["", "ada", "old", "ada old"]) {
      expect(suggestMentions(q, refs, NOW).some((i) => i.targetId === "m_old"), q).toBe(false);
    }
    expect(suggestMentions("ada", refs, NOW).filter((i) => i.kind === "user").map((i) => i.targetId)).toEqual(["u_ada"]);
  });

  it("doesn't open inside a word, such as an email address, or in a code block", () => {
    const { editor } = mount([{ type: "paragraph", attrs: { id: "b_p" } }, { type: "code", attrs: { id: "b_c", language: null } }]);
    typeText(editor, "mail ada@");
    expect(mentionState(editor.state).active).toBe(false);
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
    typeText(editor, "@a");
    expect(mentionState(editor.state).active).toBe(false);
  });

  it("closes on Escape and stays closed for that @, and lets keys through when nothing matches", () => {
    const { editor } = mount();
    typeText(editor, "@zzz");
    expect(press(editor, "ArrowDown")).toBe(false);
    press(editor, "Escape");
    typeText(editor, "z");
    expect(mentionState(editor.state).active).toBe(false);
    expect(insertMention(editor, { kind: "user", targetId: "u_ada", label: "Ada" })).toBe(false);
  });
});

describe("edge cases", () => {
  it("accepts a typed calendar date, refuses an impossible one, and caps the list at eight", () => {
    expect(suggestMentions("2026-12-31", store(), NOW)[0]).toEqual({ kind: "date", targetId: "2026-12-31", label: "2026-12-31" });
    expect(suggestMentions("2026-02-30", store(), NOW)).toEqual([]);
    const many = new RefStore();
    many.setMembers(Array.from({ length: 20 }, (_, i) => ({ id: `u_${i}`, name: `Person ${i}` })));
    expect(suggestMentions("", many, NOW)).toHaveLength(8);
  });

  it("wraps the highlight with the arrows, highlights by index, and mentions in a heading", () => {
    const { editor, ydoc } = mount([{ type: "heading", attrs: { id: "b_h", level: 2 } }]);
    typeText(editor, "@");
    press(editor, "ArrowUp");
    expect((mentionState(editor.state) as { index: number }).index).toBe(6);
    setMention(editor, { index: 2 });
    press(editor, "Tab");
    expect(yDocToDoc(ydoc).firstChild!.child(0).attrs).toEqual({ kind: "page", targetId: "p_plan" });
  });
});
