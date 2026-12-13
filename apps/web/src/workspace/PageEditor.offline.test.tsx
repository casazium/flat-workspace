// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { memoryLocal } from "../offline/testing.ts";
import { PageEditor, RECOVERED_BECAUSE, STATE_LABEL } from "./PageEditor.tsx";
import { fakeConnector } from "./testing.ts";

afterEach(() => {
  cleanup();
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
});
const NAME = "fw1:u_1:s:p_1";
const stored = (text: string) => Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text }] }] }));
const editorText = () => document.querySelector(".editor .ProseMirror")?.textContent;
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

describe("positive", () => {
  it("opens at once from the local copy, before the server answers, and keeps edits in it", async () => {
    const local = memoryLocal();
    local.stored.set(NAME, stored("from this device"));
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    // Record what the first paint showed: the editor replaces it a frame later.
    const painted: string[] = [];
    const preview = document.querySelector(".editor.preview")!;
    new MutationObserver(() => painted.push(preview.textContent ?? "")).observe(preview, { childList: true, subtree: true });
    await waitFor(() => expect(made).toHaveLength(1));
    await frame();
    expect(painted[0]).toBe("from this device");
    expect(editorText()).toBe("from this device");
    expect(document.querySelector(".editor.preview")!.childNodes).toHaveLength(0);
    expect(made[0]!.status).toBe("connecting");
    expect(screen.getByRole("status").textContent).toBe(STATE_LABEL.connecting);
    act(() => made[0]!.set("open", true));
    expect(screen.getByRole("status").textContent).toBe("Saved");
  });

  it("says edits are kept on the device while offline", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    const local = memoryLocal();
    local.stored.set(NAME, stored("offline text"));
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    await frame();
    expect(screen.getByRole("status").textContent).toBe(STATE_LABEL.offline);
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    act(() => void dispatchEvent(new Event("online")));
    expect(screen.getByRole("status").textContent).toBe(STATE_LABEL.connecting);
  });
});

describe("negative", () => {
  it("offers the text of a copy from before an update that can't be taken into the page, and deletes it", async () => {
    const OLD = "fw1:u_1:old:p_1";
    const local = memoryLocal();
    const old = jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_x" }, content: [{ type: "text", text: "kept words" }] }] });
    old.getXmlFragment("body").insert(1, [new Y.XmlElement("poll")]);
    local.stored.set(NAME, stored("the page"));
    local.stored.set(OLD, Y.encodeStateAsUpdate(old));
    local.stored.set("fw1:u_1:older:p_1", Y.encodeStateAsUpdate(new Y.Doc()));
    const marks: Array<[string, boolean]> = [];
    const { connect, made } = fakeConnector();
    const open = async (name: string, doc: Y.Doc) => (name.includes(":closed:") ? null : local.open(name, doc));
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open, mark: (name, unsent) => void marks.push([name, unsent]), older: () => [OLD, "fw1:u_1:older:p_1", "fw1:u_1:closed:p_1"] }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    await frame();
    expect(editorText()).toBe("the page");
    expect(screen.getByRole("alert").textContent).toContain(RECOVERED_BECAUSE.updated);
    expect([...local.stored.keys()]).toEqual([NAME]);
    // One that can't be opened keeps its mark, to be tried again.
    expect(marks.filter(([name]) => name !== NAME)).toEqual([[OLD, false], ["fw1:u_1:older:p_1", false]]);
  });

  it("deletes a local copy that fails validation and starts from the server's body instead", async () => {
    const local = memoryLocal();
    const bad = jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_x" } }] });
    const fragment = bad.getXmlFragment("body");
    fragment.insert(1, [(fragment.get(0) as Y.XmlElement).clone()]);
    local.stored.set(NAME, Y.encodeStateAsUpdate(bad));
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    expect(local.log).toEqual([`open ${NAME}`, `clear ${NAME}`, `open ${NAME}`]);
    expect(made[0]!.doc.getXmlFragment("body").length).toBe(0);
    expect(editorText()).toBeUndefined();
  });

  it("clears the local copy when access is gone", async () => {
    const local = memoryLocal();
    local.stored.set(NAME, stored("secret"));
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    await frame();
    act(() => made[0]!.set("revoked"));
    await waitFor(() => expect(local.log).toContain(`clear ${NAME}`));
    expect(local.stored.has(NAME)).toBe(false);
    expect(editorText()).toBeUndefined();
    expect(document.querySelector(".editor.preview")!.textContent).toBe("");
  });

  it("drops a copy whose server body turns out invalid", async () => {
    const local = memoryLocal();
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    const bad = jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_x" } }] });
    const fragment = bad.getXmlFragment("body");
    fragment.insert(1, [(fragment.get(0) as Y.XmlElement).clone()]);
    Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(bad));
    act(() => made[0]!.set("open", true));
    expect(screen.getByRole("status").textContent).toBe(STATE_LABEL.invalid);
    await waitFor(() => expect(local.log).toContain(`clear ${NAME}`));
  });
});

describe("edge cases", () => {
  it("waits for the server when the local copy is empty, and works when IndexedDB isn't there", async () => {
    const local = memoryLocal();
    const { connect, made } = fakeConnector();
    const view = render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    await frame();
    expect(editorText()).toBeUndefined();
    act(() => made[0]!.set("open", true));
    expect(editorText()).toBe("");
    view.unmount();
    const none = fakeConnector();
    render(<PageEditor pageId="p_2" connect={none.connect} local={{ name: "fw1:x", open: async () => null }} />);
    await waitFor(() => expect(none.made).toHaveLength(1));
  });

  it("closes the copy and never connects if unmounted while the copy is loading", async () => {
    const local = memoryLocal();
    let release = () => {};
    const slow = (name: string, doc: Y.Doc) => new Promise<Awaited<ReturnType<typeof local.open>>>((r) => (release = () => void local.open(name, doc).then(r)));
    const { connect, made } = fakeConnector();
    const view = render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: slow }} />);
    view.unmount();
    release();
    await waitFor(() => expect(local.log).toContain(`destroy ${NAME}`));
    expect(made).toHaveLength(0);
  });
});
