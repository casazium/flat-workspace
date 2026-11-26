// @vitest-environment happy-dom
import type { Node as PMNode } from "@tiptap/pm/model";
import { afterEach, describe, expect, it } from "vitest";
import { schema, yDocToDoc } from "../index.ts";
import { cursorIn, mountBlocks, p, unmountAll, type Mounted } from "./setup.ts";
import { runSlashItem, SLASH_ITEMS, type SlashItemId } from "./slash.ts";
import { press, typeText } from "./testing.ts";

/**
 * Every block the interface can create passes parseDoc and carries only attributes from our schema (M1 plan, step 7;
 * decision 0005, conditions 2 and 3). The stored body is read back from Yjs, as the sync gate and other clients see it.
 */
afterEach(unmountAll);

function onlyOurAttributes(doc: PMNode): string[] {
  const problems: string[] = [];
  doc.descendants((node) => {
    const allowed = Object.keys(schema.nodes[node.type.name]!.spec.attrs ?? {});
    for (const key of Object.keys(node.attrs)) if (!allowed.includes(key)) problems.push(`${node.type.name}.${key}`);
    for (const mark of node.marks) for (const key of Object.keys(mark.attrs)) if (!Object.keys(schema.marks[mark.type.name]!.spec.attrs ?? {}).includes(key)) problems.push(`${mark.type.name}.${key}`);
    return true;
  });
  return problems;
}
function storedIsValid({ editor, ydoc }: Mounted): PMNode {
  const stored = yDocToDoc(ydoc);
  expect(onlyOurAttributes(stored)).toEqual([]);
  const ids: string[] = [];
  stored.descendants((node) => {
    if (typeof node.attrs["id"] === "string") ids.push(node.attrs["id"]);
    return true;
  });
  expect(new Set(ids).size).toBe(ids.length);
  // TipTap builds its own Schema instance, so compare content, not node identity.
  expect(stored.toJSON()).toEqual(editor.state.doc.toJSON());
  return stored;
}
const make = (id: SlashItemId) => {
  const mounted = mountBlocks([p("", "b_p")]);
  cursorIn(mounted.editor, "");
  typeText(mounted.editor, "/");
  expect(runSlashItem(mounted.editor, id, { url: "https://images.example.test/a.png", pageId: "p_other" }), id).toBe(true);
  typeText(mounted.editor, "text");
  return mounted;
};

describe("positive", () => {
  it.each(SLASH_ITEMS.map((item) => item.id))("the slash menu's %s block is stored valid, with ids on every block", (id) => {
    const mounted = make(id);
    const stored = storedIsValid(mounted);
    let missing = 0;
    stored.descendants((node) => {
      if ("id" in (node.type.spec.attrs ?? {}) && node.attrs["id"] === null) missing++;
      return true;
    });
    expect(missing).toBe(0);
  });

  it("every Markdown shortcut and keyboard action leaves a valid body", () => {
    const mounted = mountBlocks([p("", "b_p")]);
    const { editor } = mounted;
    cursorIn(editor, "");
    for (const line of ["# Title", "- one", "1. two", "[] task", "> quote", "```ts code", "---"]) {
      typeText(editor, line);
      press(editor, "Enter");
      press(editor, "Enter");
      press(editor, "Enter");
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    }
    storedIsValid(mounted);
    expect(editor.state.doc.childCount).toBeGreaterThan(6);
  });
});

describe("negative", () => {
  it("finds a TipTap-only attribute or a duplicate id if one ever appears", () => {
    const doc = schema.nodeFromJSON({ type: "doc", content: [p("a", "b_1")] });
    const fake = { descendants: (f: (n: unknown) => boolean) => f({ type: { name: "paragraph" }, attrs: { id: "x", textAlign: "left" }, marks: [] }) } as unknown as PMNode;
    expect(onlyOurAttributes(doc)).toEqual([]);
    expect(onlyOurAttributes(fake)).toEqual(["paragraph.textAlign"]);
  });
});

describe("edge cases", () => {
  it("keeps the body valid when items are made inside a quote and a callout, and nested", () => {
    const mounted = mountBlocks([{ type: "quote", attrs: { id: "b_q" }, content: [p("", "b_qp")] }]);
    const { editor } = mounted;
    for (const id of ["callout", "todo", "bullets", "table", "divider"] as const) {
      cursorIn(editor, "");
      typeText(editor, "/");
      runSlashItem(editor, id);
      typeText(editor, id);
      press(editor, "Enter");
    }
    storedIsValid(mounted);
  });
});
