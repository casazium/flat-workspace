// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { memoryLocal } from "../offline/testing.ts";
import { MAX_STALE_REFUSALS, PageEditor, RECOVERED_BECAUSE, STATE_LABEL } from "./PageEditor.tsx";
import { fakeConnector, typeInto, type FakeConnection } from "./testing.ts";

/**
 * Access that moves between view and edit while a page is open (M2 PR 6b): the server closes with 4430, and the page
 * reopens from the server at the new level, offering back any text that hadn't been saved.
 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const NAME = "fw1:u_1:s:p_1";
const body = (t: string) => Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: t }] }] }));
const editorDom = () => document.querySelector(".editor .ProseMirror");
const status = () => screen.getByRole("status");

function openAs(c: FakeConnection, readOnly: boolean): void {
  c.readOnly = readOnly;
  act(() => c.set("open", true));
}
/** The text the notice's download button offers. */
async function offered(): Promise<string> {
  let saved: Blob | null = null;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    saved = blob as Blob;
    return "blob:recovered";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  fireEvent.click(screen.getByRole("button", { name: "Download the text" }));
  return (saved as Blob | null)?.text() ?? "";
}
/** Edit becomes view with "typed just before" unsent on the device; returns the connections made. */
async function droppedToView() {
  const local = memoryLocal();
  local.stored.set(NAME, body("typed just before"));
  const { connect, made } = fakeConnector();
  render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
  await waitFor(() => expect(made).toHaveLength(1));
  openAs(made[0]!, false);
  await waitFor(() => expect(editorDom()).not.toBeNull());
  changeAccess(made[0]!, true);
  await waitFor(() => expect(made).toHaveLength(2));
  return { made, local };
}
function changeAccess(c: FakeConnection, unsent: boolean): void {
  c.unsent = unsent;
  act(() => c.set("access-changed"));
}

describe("positive", () => {
  it("shows a view-only page as view only, and doesn't let it be edited", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, true);
    await waitFor(() => expect(editorDom()).not.toBeNull());
    expect(status().textContent).toBe(STATE_LABEL["view-only"]);
    expect(editorDom()!.getAttribute("contenteditable")).toBe("false");
  });

  it("reopens from the server when edit becomes view, drops the local copy, and offers back unsent text", async () => {
    const local = memoryLocal();
    local.stored.set(NAME, body("typed just before"));
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open }} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, false);
    await waitFor(() => expect(editorDom()?.getAttribute("contenteditable")).toBe("true"));
    changeAccess(made[0]!, true);
    await waitFor(() => expect(made).toHaveLength(2));
    expect(made[0]!.closed).toBe(true);
    expect(local.log).toContain(`clear ${NAME}`);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(RECOVERED_BECAUSE["access-changed"]);
    expect(alert.textContent).not.toContain(RECOVERED_BECAUSE.refused);
    openAs(made[1]!, true);
    await waitFor(() => expect(status().textContent).toBe(STATE_LABEL["view-only"]));
    expect(editorDom()!.getAttribute("contenteditable")).toBe("false");
  });
});

describe("negative", () => {
  it("offers nothing back when no edit was waiting", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, false);
    changeAccess(made[0]!, false);
    await waitFor(() => expect(made).toHaveLength(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("isn't mistaken for a loss of access: nothing says the page is closed to you", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, false);
    changeAccess(made[0]!, false);
    await waitFor(() => expect(made).toHaveLength(2));
    expect(status().textContent).not.toBe(STATE_LABEL["no-access"]);
    expect(status().textContent).toBe(STATE_LABEL.connecting);
  });
});

describe("edge cases", () => {
  it("follows view to edit and back again, reopening each time, with no limit like the refusal's", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, true);
    changeAccess(made[0]!, false);
    await waitFor(() => expect(made).toHaveLength(2));
    openAs(made[1]!, false);
    await waitFor(() => expect(editorDom()?.getAttribute("contenteditable")).toBe("true"));
    expect(status().textContent).toBe(STATE_LABEL.saved);
    changeAccess(made[1]!, false);
    await waitFor(() => expect(made).toHaveLength(3));
    openAs(made[2]!, true);
    await waitFor(() => expect(editorDom()?.getAttribute("contenteditable")).toBe("false"));
  });

  it("offers back the text in memory when there is no local copy", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    Y.applyUpdate(made[0]!.doc, body("only in memory"));
    openAs(made[0]!, false);
    changeAccess(made[0]!, true);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    // The page reconnects from the server's copy, which can come a moment after the alert.
    await waitFor(() => expect(made).toHaveLength(2));
    expect(made[1]!.doc).not.toBe(made[0]!.doc);
  });

  it("reconnects quietly when the reopened page is refused at once with nothing of its own, keeping the text offered (M2 PR 14c)", async () => {
    const { made, local } = await droppedToView();
    expect(await offered()).toBe("typed just before");
    // The server refuses edits the old connection sent, on the reopened page, whose document holds nothing of its own.
    made[1]!.unsent = true;
    act(() => made[1]!.set("rejected"));
    await waitFor(() => expect(made).toHaveLength(3));
    expect(made[1]!.closed).toBe(true);
    expect(made[2]!.doc).toBe(made[1]!.doc);
    expect(local.log.filter((l) => l.startsWith("clear"))).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain(RECOVERED_BECAUSE["access-changed"]);
    expect(await offered()).toBe("typed just before");
    expect(status().textContent).toBe(STATE_LABEL.connecting);
    // Not counted as a refusal: the page opens, read-only, instead of stopping at "refused again".
    openAs(made[2]!, true);
    await waitFor(() => expect(status().textContent).toBe(STATE_LABEL["view-only"]));
    expect(editorDom()!.getAttribute("contenteditable")).toBe("false");
  });

  it("isn't stopped by a quiet reconnect after a real refusal: the reopened page still opens", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, false);
    typeInto(made[0]!.doc, "typed offline");
    act(() => made[0]!.set("rejected"));
    await waitFor(() => expect(made).toHaveLength(2));
    expect(screen.getByRole("alert").textContent).toContain(RECOVERED_BECAUSE.refused);
    act(() => made[1]!.set("rejected"));
    await waitFor(() => expect(made).toHaveLength(3));
    openAs(made[2]!, true);
    await waitFor(() => expect(status().textContent).toBe(STATE_LABEL["view-only"]));
    expect(await offered()).toBe("typed offline");
  });

  it(`handles the refusal after ${MAX_STALE_REFUSALS} quiet reconnects like any other, so it can't loop`, async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    for (let i = 0; i < MAX_STALE_REFUSALS; i++) {
      act(() => made[i]!.set("rejected"));
      await waitFor(() => expect(made).toHaveLength(i + 2));
      expect(made[i + 1]!.doc).toBe(made[0]!.doc);
    }
    act(() => made[MAX_STALE_REFUSALS]!.set("rejected"));
    // A real refusal: the page reloads from the server with a new document, with nothing to offer back.
    await waitFor(() => expect(made).toHaveLength(MAX_STALE_REFUSALS + 2));
    expect(made[MAX_STALE_REFUSALS + 1]!.doc).not.toBe(made[0]!.doc);
    expect(screen.queryByRole("alert")).toBeNull();
    // And the next one, soon after, stops the page.
    act(() => made[MAX_STALE_REFUSALS + 1]!.set("too-large"));
    expect(status().textContent).toBe(STATE_LABEL.rejected);
  });

  it("treats a too-large body as real even with nothing of its own: it's about the page's size", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.set("too-large"));
    await waitFor(() => expect(made).toHaveLength(2));
    expect(made[1]!.doc).not.toBe(made[0]!.doc);
  });

  it("says why when what the device added was too large for the page, and offers it back", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    openAs(made[0]!, false);
    typeInto(made[0]!.doc, "one paste too many");
    act(() => made[0]!.set("too-large"));
    await waitFor(() => expect(made).toHaveLength(2));
    expect(screen.getByRole("alert").textContent).toContain(RECOVERED_BECAUSE.full);
    expect(screen.getByRole("alert").textContent).not.toContain(RECOVERED_BECAUSE.refused);
    expect(await offered()).toBe("one paste too many");
  });

  it("offers nothing when the unsent change left no text, as when everything was deleted", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    await waitFor(() => expect(made).toHaveLength(1));
    Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" } }] })));
    openAs(made[0]!, false);
    changeAccess(made[0]!, true);
    await waitFor(() => expect(made).toHaveLength(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a refusal holding text, after the reopen, replaces the notice with that text", async () => {
    const { made } = await droppedToView();
    typeInto(made[1]!.doc, "typed after the reopen");
    act(() => made[1]!.set("rejected"));
    await waitFor(() => expect(made).toHaveLength(3));
    expect(screen.getByRole("alert").textContent).toContain(RECOVERED_BECAUSE.refused);
    expect(await offered()).toBe("typed after the reopen");
  });
});
