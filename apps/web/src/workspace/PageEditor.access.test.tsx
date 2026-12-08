// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { memoryLocal } from "../offline/testing.ts";
import { PageEditor, RECOVERED_BECAUSE, STATE_LABEL } from "./PageEditor.tsx";
import { fakeConnector, type FakeConnection } from "./testing.ts";

/**
 * Access that moves between view and edit while a page is open (M2 PR 6b): the server closes with 4430, and the page
 * reopens from the server at the new level, offering back any text that hadn't been saved.
 */

afterEach(cleanup);
const NAME = "fw1:u_1:s:p_1";
const body = (t: string) => Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: t }] }] }));
const editorDom = () => document.querySelector(".editor .ProseMirror");
const status = () => screen.getByRole("status");

function openAs(c: FakeConnection, readOnly: boolean): void {
  c.readOnly = readOnly;
  act(() => c.set("open", true));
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
});
