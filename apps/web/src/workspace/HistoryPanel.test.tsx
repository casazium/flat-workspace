// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { jsonToYDoc, replaceBody } from "@workspace/editor";
import { editingExtensions, mountEditor, RefStore } from "@workspace/editor/tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import { menuOf, offered, offeredBeside, pick } from "../ui/testing.ts";
import { ApiError, type PageVersion, type VersionBody } from "./api.ts";
import { editedBy, HistoryPanel, kindLabel, VersionView, type HistoryApi, type HistoryPanelProps, type VersionViewProps } from "./HistoryPanel.tsx";
import { fakeConnector, fakeWorld, page, typeInto } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/** A page's history (M5 PR 4): its versions, one of them against the page as it is in a real editor, and restoring. */
const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const p = (id: string, text: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
const doc = (...content: object[]) => ({ type: "doc", content });
const version = (id: string, over: Partial<PageVersion> = {}): PageVersion => ({ id, takenAt: `2026-12-1${id.length}T10:00:00.000Z`, kind: "edits", title: "Alpha", authors: [{ id: "u_1", name: "Ada" }], ...over });
const bodyOf = (v: PageVersion, content: object = doc(p("a", "old text"))): VersionBody => ({ ...v, doc: content });

/** The server's history of one page, newest first, two at a time. */
function fakeHistory(versions: PageVersion[], bodies: Record<string, object> = {}) {
  const calls: string[] = [];
  const api: HistoryApi = {
    versions: async (_page, after) => {
      calls.push(`list ${after ?? ""}`);
      const from = after === undefined ? 0 : versions.findIndex((v) => v.id === after) + 1;
      return { versions: versions.slice(from, from + 2), more: versions.length > from + 2 };
    },
    version: async (_page, id) => {
      calls.push(`read ${id}`);
      const found = versions.find((v) => v.id === id);
      if (found === undefined) throw new ApiError(404, "that version isn't kept any more");
      return bodyOf(found, bodies[id]);
    },
    restoreVersion: async (_page, id) => {
      calls.push(`restore ${id}`);
      return { outcome: "restored" };
    },
  };
  return { api, calls };
}

function editorOn(...content: object[]) {
  const element = document.createElement("div");
  document.body.append(element);
  const ydoc = jsonToYDoc(doc(...content));
  const editor = mountEditor({ element, ydoc, extensions: editingExtensions() });
  editors.push(editor);
  return { editor, ydoc };
}

function panel(api: HistoryApi, over: Partial<HistoryPanelProps> = {}) {
  const shown: Array<string | null> = [];
  const props: HistoryPanelProps = { pageId: "p_1", me: "u_1", api, shown: null, onShow: (v) => shown.push(v?.id ?? null), restored: 0, onClose: () => shown.push("closed"), ...over };
  const view = render(<HistoryPanel {...props} />);
  return { shown, props, again: (next: Partial<HistoryPanelProps>) => view.rerender(<HistoryPanel {...props} {...next} />) };
}
const rows = () => within(screen.getByRole("complementary", { name: "Page history" })).getAllByRole("listitem").map((li) => li.querySelector("button")!);

function view(v: VersionBody, over: Partial<VersionViewProps> = {}) {
  const restores: string[] = [];
  const props: VersionViewProps = { version: v, title: "Alpha", editor: null, refs: new RefStore(), openPage: () => {}, attachments: { url: () => "" }, restoring: false, problem: null, onRestore: () => restores.push(v.id), ...over };
  render(<VersionView {...props} />);
  return { restores };
}
const marks = () => [...document.querySelectorAll<HTMLElement>(".version [data-since]")].map((e) => `${e.dataset["since"]} ${e.textContent}`);
const restoreButton = () => screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement;

describe("positive", () => {
  it("lists the versions with when, why and by whom, and shows the one chosen", async () => {
    const { api, calls } = fakeHistory([version("v", { kind: "restore", authors: [] }), version("vv", { authors: [{ id: "u_2", name: "Ben" }, { id: "u_1", name: "Ada" }] })]);
    const { shown } = panel(api);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const [now, restored, edited] = [rows()[0]!, rows()[1]!, rows()[2]!];
    expect(now.textContent).toBe("The page now");
    expect(now.getAttribute("aria-current")).toBe("true");
    expect(restored.querySelector(".kind")!.textContent).toBe("Before a version was restored");
    expect(restored.querySelector(".authors")).toBeNull();
    expect(edited.querySelector(".kind")).toBeNull();
    expect(edited.querySelector(".authors")!.textContent).toBe("You and Ben");
    expect(edited.querySelector("time")!.getAttribute("datetime")).toBe("2026-12-12T10:00:00.000Z");
    fireEvent.click(edited);
    await waitFor(() => expect(shown).toEqual(["vv"]));
    fireEvent.click(now);
    expect(shown).toEqual(["vv", null]);
    expect(calls).toEqual(["list ", "read vv"]);
  });

  it("labels an agent's versions with how the agent was reached, and the API token's name", async () => {
    const { api } = fakeHistory([version("v", { kind: "agent", agent: { via: "chat", name: null } }), version("vv", { kind: "agent", agent: { via: "mcp", name: "Laptop" } })]);
    panel(api);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows()[1]!.querySelector(".kind")!.textContent).toBe("Changed by AI in chat");
    expect(rows()[2]!.querySelector(".kind")!.textContent).toBe("Changed by an AI tool (Laptop)");
    expect(rows()[1]!.querySelector(".authors")!.textContent).toBe("You");
  });

  it("marks what changed since against the page in the editor, and follows the page as it is written in", async () => {
    const { editor, ydoc } = editorOn(p("a", "new text"), p("b", "same"), p("n", "extra"));
    view(bodyOf(version("v"), doc(p("a", "old text"), p("b", "same"), p("c", "dropped"))), { editor });
    expect(marks()).toEqual(["changed old text", "removed dropped", "added extra"]);
    expect(screen.getByRole("status").textContent).toContain("Blocks since then: 1 changed, 1 removed, 1 added.");
    expect(document.querySelector(".version [contenteditable=true]")).toBeNull();
    act(() => replaceBody(ydoc, doc(p("a", "old text"), p("b", "same"), p("c", "dropped"))));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("It's the same now."));
    // The marks are drawn again just after the line is.
    await waitFor(() => expect(marks()).toEqual([]));
  });

  it("opens from the page, restores the version shown, and goes back to the page, for someone who can edit it", async () => {
    const { api, rows: rowService } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const history = fakeHistory([version("v")], { v: doc(p("a", "old text")) });
    Object.assign(api, history.api);
    const { connect, made } = fakeConnector();
    render(<Workspace api={api} connect={connect} rows={rowService} path="/p/p_a" navigate={() => {}} />);
    await waitFor(() => expect(made).toHaveLength(1));
    typeInto(made[0]!.doc, "new text", "a");
    act(() => made[0]!.set("open", true));
    await pick("History");
    expect(offeredBeside("History")).toContain("Close history");
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    await waitFor(() => expect(rows()).toHaveLength(2));
    const saved = document.querySelector("header .save-state")!;
    expect(saved.textContent).toBe("Saved");
    fireEvent.click(rows()[1]!);
    await waitFor(() => expect(marks()).toEqual(["changed old text"]));
    // How the page is saved would seem to be about the old version.
    expect(saved.textContent).toBe("");
    // The page stays open underneath, out of sight.
    const pane = document.querySelector(".editor-pane")!;
    expect(pane.closest("[hidden]")).not.toBeNull();
    expect(made[0]!.closed).toBe(false);
    fireEvent.click(restoreButton());
    await waitFor(() => expect(screen.queryByRole("region", { name: "Old version" })).toBeNull());
    expect(pane.closest("[hidden]")).toBeNull();
    expect(saved.textContent).toBe("Saved");
    // Read again: what the page was before is a version now.
    await waitFor(() => expect(history.calls).toEqual(["list ", "read v", "restore v", "list "]));
    const close = screen.getByRole("button", { name: "Close" });
    // As a press does in a browser.
    close.focus();
    fireEvent.click(close);
    expect(screen.queryByRole("complementary", { name: "Page history" })).toBeNull();
    expect(document.activeElement).toBe(menuOf("History"));
  });

  it("names who edited, you first, counting those it can't name and those past three", () => {
    const who = (...names: Array<string | null>) => names.map((name, i) => ({ id: name === null ? null : `u_${i}`, name }));
    expect(editedBy(who("Ada", "Ben"), "u_1")).toBe("You and Ada");
    expect(editedBy(who("Ada", "Ben", "Cy"), "")).toBe("Ada, Ben and Cy");
    expect(editedBy(who("Ada", "Ben", "Cy", "Di"), "")).toBe("Ada, Ben and 2 others");
    expect(editedBy(who("Ada", null), "")).toBe("Ada and 1 other");
    expect(editedBy(who("Ada", "Ben", "Cy", null), "u_0")).toBe("You, Ben and 2 others");
    expect(editedBy(who(null), "")).toBe("Someone");
    expect(editedBy(who(null, null), "")).toBe("2 people");
  });

  it("names authors whose accounts were deleted as one entry after the names (M7 PR 4)", () => {
    const gone = { id: null, name: null, deleted: true as const };
    const hidden = { id: null, name: null };
    const ada = { id: "u_a", name: "Ada" };
    expect(editedBy([gone], "")).toBe("A deleted account");
    expect(editedBy([gone, gone], "")).toBe("2 deleted accounts");
    expect(editedBy([gone, ada], "")).toBe("Ada and a deleted account");
    expect(editedBy([ada, gone, hidden], "")).toBe("Ada, a deleted account and 1 other");
    expect(editedBy([gone, hidden], "")).toBe("A deleted account and 1 other");
    expect(editedBy([gone, gone, hidden, hidden], "")).toBe("2 deleted accounts and 2 others");
    expect(editedBy([ada, { id: "u_b", name: "Ben" }, { id: "u_c", name: "Cy" }, gone], "u_a")).toBe("You, Ben and 2 others");
    // A name is never changed: only our words start with a capital.
    expect(editedBy([{ id: "u_z", name: "zoë" }, gone], "")).toBe("zoë and a deleted account");
  });
});

describe("negative", () => {
  it("offers no history to someone who can only view the page", async () => {
    const guest = { user: { id: "u_g", email: "gil@example.test", name: "Gil" }, workspaces: [{ id: "w_1", name: "Studio", role: "guest" as const }] };
    const { api, rows: rowService } = fakeWorld([page({ id: "p_a", title: "Alpha" })], guest);
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rowService} path="/p/p_a" navigate={() => {}} />);
    await screen.findByLabelText("Page title");
    expect(offered("History")).toBe(false);
  });

  it("says when the list or a version can't be had, and keeps what is there", async () => {
    const { api } = fakeHistory([version("v")]);
    panel({ ...api, versions: async () => Promise.reject(new ApiError(0, "can't reach the server")) });
    expect((await screen.findByRole("alert")).textContent).toBe("can't reach the server");
    expect(screen.queryByText("Loading…")).toBeNull();
    cleanup();
    const { shown } = panel({ ...api, version: async () => Promise.reject(new ApiError(404, "that version isn't kept any more")) });
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(rows()[1]!);
    expect((await screen.findByRole("alert")).textContent).toBe("that version isn't kept any more");
    expect(rows()).toHaveLength(2);
    expect(rows()[1]!.getAttribute("aria-busy")).toBe("false");
    expect(shown).toEqual([]);
  });

  it("says why a restore was refused, and leaves the version on screen", async () => {
    const { api, rows: rowService } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const history = fakeHistory([version("v", { title: "Other" })]);
    Object.assign(api, history.api, { restoreVersion: async () => Promise.reject(new ApiError(409, "the version couldn't be restored: no")) });
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rowService} path="/p/p_a" navigate={() => {}} />);
    await pick("History");
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(rows()[1]!);
    await screen.findByRole("region", { name: "Old version" });
    fireEvent.click(restoreButton());
    expect((await screen.findByRole("alert")).textContent).toBe("the version couldn't be restored: no");
    expect(screen.getByRole("region", { name: "Old version" })).toBeTruthy();
    await waitFor(() => expect(restoreButton().disabled).toBe(false));
    // Choosing a version again starts afresh.
    fireEvent.click(rows()[1]!);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("region", { name: "Old version" })).toBeTruthy();
  });

  it("can't restore what it can't read, or what is the same already", () => {
    view(bodyOf(version("v"), { type: "doc", content: [{ type: "script" }] }));
    expect(screen.getByRole("status").textContent).toContain("This version can't be shown.");
    expect(restoreButton().disabled).toBe(true);
    cleanup();
    const { restores } = view(bodyOf(version("v"), doc(p("a", "x"))), { editor: editorOn(p("a", "x")).editor });
    expect(restoreButton().disabled).toBe(true);
    fireEvent.click(restoreButton());
    expect(restores).toEqual([]);
  });
});

describe("edge cases", () => {
  it("labels an agent's version with no token name, or with nothing said of how, all the same", () => {
    expect(kindLabel({ kind: "agent", agent: { via: "mcp", name: null } })).toBe("Changed by an AI tool");
    expect(kindLabel({ kind: "agent" })).toBe("Changed by AI");
    expect(kindLabel({ kind: "edits" })).toBeNull();
  });

  it("shows older versions a page at a time, each once, though a new one arrived meanwhile", async () => {
    const versions = [version("v"), version("vv"), version("vvv")];
    const { api, calls } = fakeHistory(versions);
    const { again } = panel({ ...api, versions: async (page, after) => (after === undefined ? api.versions(page) : { versions: [versions[1]!, versions[2]!], more: false }) });
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: "Show older versions" }));
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(screen.queryByRole("button", { name: "Show older versions" })).toBeNull();
    expect(calls).toEqual(["list "]);
    again({ restored: 1 });
    await waitFor(() => expect(calls).toEqual(["list ", "list "]));
  });

  it("keeps the list when older versions can't be had", async () => {
    const { api } = fakeHistory([version("v"), version("vv"), version("vvv")]);
    panel({ ...api, versions: async (page, after) => (after === undefined ? api.versions(page) : Promise.reject(new ApiError(0, "can't reach the server"))) });
    fireEvent.click(await screen.findByRole("button", { name: "Show older versions" }));
    expect((await screen.findByRole("alert")).textContent).toBe("can't reach the server");
    expect(rows()).toHaveLength(3);
  });

  it("says a page has no versions yet", async () => {
    panel(fakeHistory([]).api);
    expect(await screen.findByText(/No earlier versions yet/)).toBeTruthy();
    expect(rows()).toHaveLength(1);
  });

  it("shows the version chosen last, whichever answer comes first", async () => {
    const versions = [version("v"), version("vv")];
    const answers = new Map<string, () => void>();
    const { shown } = panel({ ...fakeHistory(versions).api, version: (_page, id) => new Promise((resolve, reject) => answers.set(id, () => (id === "v" ? reject(new Error("late")) : resolve(bodyOf(versions[1]!))))) });
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(rows()[1]!);
    expect(rows()[1]!.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(rows()[2]!);
    await act(async () => answers.get("vv")!());
    await act(async () => answers.get("v")!());
    expect(shown).toEqual(["vv"]);
    expect(screen.queryByRole("alert")).toBeNull();
    // Nor does a version that comes after going back to the page.
    fireEvent.click(rows()[2]!);
    fireEvent.click(rows()[0]!);
    await act(async () => answers.get("vv")!());
    expect(shown).toEqual(["vv", null]);
  });

  it("offers a version whose text is the same but whose title isn't, and names an empty title", () => {
    const { editor } = editorOn(p("a", "x"));
    const { restores } = view(bodyOf(version("v", { title: " " }), doc(p("a", "x"))), { editor });
    expect(screen.getByRole("status").textContent).toContain("Its text is the same now.");
    expect(screen.getByText("Titled “Untitled”")).toBeTruthy();
    fireEvent.click(restoreButton());
    expect(restores).toEqual(["v"]);
    cleanup();
    // From before titles were kept: nothing to say about the title.
    view(bodyOf(version("v", { title: null }), doc(p("a", "x"))), { editor });
    expect(restoreButton().disabled).toBe(true);
  });

  it("shows a version before the page's editor is ready, with nothing marked", () => {
    view(bodyOf(version("v", { title: "Then" })));
    expect(document.querySelector(".version")!.textContent).toBe("old text");
    expect(marks()).toEqual([]);
  });
});
