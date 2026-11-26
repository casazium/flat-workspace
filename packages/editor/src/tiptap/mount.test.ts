// @vitest-environment happy-dom
import { Extension, Mark, Node, type Editor } from "@tiptap/core";
import { BODY, DocumentError, encodeDoc, jsonToYDoc, decodeDoc, yDocToDoc } from "@workspace/editor";
import { generateDocument } from "@workspace/editor/fixtures";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mountEditor } from "./mount.ts";

const para = (text: string, id: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
const simple = { type: "doc", content: [para("hello", "a"), para("world", "b")] };

const editors: Editor[] = [];
const host = () => {
  const el = document.createElement("div");
  document.body.append(el);
  return el;
};
const mount = (ydoc: Y.Doc, editable = true) => {
  const editor = mountEditor({ element: host(), ydoc, editable });
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

describe("mountEditor", () => {
  describe("positive", () => {
    it("shows the stored body", () => {
      const editor = mount(jsonToYDoc(simple));
      expect(editor.getJSON()).toEqual(yDocToDoc(jsonToYDoc(simple)).toJSON());
      expect(editor.view.dom.querySelectorAll("p")).toHaveLength(2);
      expect(editor.view.dom.querySelector("p")?.getAttribute("data-id")).toBe("a");
    });

    it("writes edits back into the same Yjs body, in our format", () => {
      const ydoc = jsonToYDoc(simple);
      const editor = mount(ydoc);
      editor.commands.insertContentAt(editor.state.doc.content.size, para("typed", "c"));
      const stored = yDocToDoc(ydoc);
      expect(stored.childCount).toBe(3);
      expect(stored.lastChild?.textContent).toBe("typed");
      expect(stored.lastChild?.attrs["id"]).toBe("c");
    });

    it("keeps two editors in sync through Yjs updates", () => {
      const a = jsonToYDoc(simple);
      const b = decodeDoc(encodeDoc(a));
      a.on("update", (u: Uint8Array) => Y.applyUpdate(b, u, "remote"));
      b.on("update", (u: Uint8Array, origin: unknown) => origin !== "remote" && Y.applyUpdate(a, u, "remote"));
      const editorA = mount(a);
      const editorB = mount(b);
      editorA.commands.insertContentAt(0, para("from A", "x"));
      expect(editorB.getText()).toContain("from A");
      expect(editorB.getJSON()).toEqual(editorA.getJSON());
    });

    it("loads every block type from the benchmark page", () => {
      const editor = mount(jsonToYDoc(generateDocument({ blocks: 200, seed: 4 })));
      const types = new Set<string>();
      editor.state.doc.forEach((n) => types.add(n.type.name));
      expect(types.size).toBe(15);
      expect(editor.state.doc.childCount).toBe(200);
    });

    it("can mount read-only", () => {
      const editor = mount(jsonToYDoc(simple), false);
      expect(editor.isEditable).toBe(false);
      expect(editor.view.dom.getAttribute("contenteditable")).toBe("false");
    });

    it("opens an empty body as a new page", () => {
      const editor = mount(new Y.Doc());
      expect(editor.state.doc.childCount).toBe(1);
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    });

    it("accepts behavior-only extensions", () => {
      const extra = Extension.create({ name: "probe" });
      const editor = mountEditor({ element: host(), ydoc: jsonToYDoc(simple), extensions: [extra] });
      editors.push(editor);
      expect(editor.extensionManager.extensions.map((e) => e.name)).toContain("probe");
    });

    it("calls onValidated once, after validation and before the editor exists", () => {
      const element = host();
      const calls: boolean[] = [];
      const editor = mountEditor({
        element,
        ydoc: jsonToYDoc(simple),
        onValidated: () => calls.push(element.querySelector(".ProseMirror") !== null),
      });
      editors.push(editor);
      expect(calls).toEqual([false]);
    });
  });

  describe("negative", () => {
    it.each([
      ["a new node", Node.create({ name: "whiteboard", group: "block" })],
      ["a new mark", Mark.create({ name: "highlight" })],
      ["an extension named like one of our nodes", Extension.create({ name: "paragraph" })],
    ])("refuses extra extensions that would change the schema: %s", (_label, extra) => {
      expect(() => mountEditor({ element: host(), ydoc: jsonToYDoc(simple), extensions: [extra] })).toThrow(/would change the document schema/);
      expect(document.querySelector(".ProseMirror")).toBeNull();
    });

    it("never calls onValidated for an invalid body", () => {
      const ydoc = new Y.Doc();
      ydoc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("image")]);
      let called = false;
      expect(() => mountEditor({ element: host(), ydoc, onValidated: () => (called = true) })).toThrow(DocumentError);
      expect(called).toBe(false);
    });

    it("refuses a body with an unsafe link card before TipTap sees it", () => {
      const ydoc = jsonToYDoc(simple);
      const card = new Y.XmlElement("linkCard");
      card.setAttribute("url", "javascript:alert(1)");
      ydoc.getXmlFragment(BODY).insert(0, [card]);
      expect(() => mount(ydoc)).toThrow(DocumentError);
      expect(document.querySelector(".ProseMirror")).toBeNull();
    });

    it("refuses a body with an image missing its attachment (TipTap alone would accept it)", () => {
      const ydoc = new Y.Doc();
      ydoc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("image")]);
      expect(() => mount(ydoc)).toThrow(/attachmentId is required/);
    });

    it("refuses a detached or missing element", () => {
      expect(() => mountEditor({ element: document.createElement("div"), ydoc: new Y.Doc() })).toThrow(/attached/);
      expect(() => mountEditor({ element: null as unknown as HTMLElement, ydoc: new Y.Doc() })).toThrow(/attached/);
    });

    it("does not change the stored body when mounted read-only", () => {
      const ydoc = jsonToYDoc(simple);
      const before = encodeDoc(ydoc);
      mount(ydoc, false);
      expect(yDocToDoc(decodeDoc(encodeDoc(ydoc))).eq(yDocToDoc(decodeDoc(before)))).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("keeps the Yjs body intact after the editor is destroyed, and a new editor can mount it", () => {
      const ydoc = jsonToYDoc(simple);
      const first = mountEditor({ element: host(), ydoc });
      first.commands.insertContentAt(first.state.doc.content.size, para("kept", "k"));
      first.destroy();
      expect(yDocToDoc(ydoc).lastChild?.textContent).toBe("kept");
      const second = mount(ydoc);
      expect(second.getText()).toContain("kept");
    });

    it("two editors on the same Y.Doc see each other's edits immediately", () => {
      const ydoc = jsonToYDoc(simple);
      const a = mount(ydoc);
      const b = mount(ydoc);
      a.commands.insertContentAt(0, para("shared", "s"));
      expect(b.getText()).toContain("shared");
    });

    it("mounts text with emoji, RTL and only whitespace exactly", () => {
      const text = "   שלום 👋🏽  ";
      const editor = mount(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }));
      expect(editor.state.doc.firstChild?.textContent).toBe(text);
    });

    it("validates before every mount, so a body broken after a successful mount is refused next time", () => {
      const ydoc = jsonToYDoc(simple);
      mount(ydoc).destroy();
      ydoc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("pageLink")]);
      expect(() => mount(ydoc)).toThrow(/pageId is required/);
    });

    it("accepts an empty list of extra extensions", () => {
      expect(mountEditor({ element: host(), ydoc: jsonToYDoc(simple), extensions: [] }).isEditable).toBe(true);
    });
  });
});
