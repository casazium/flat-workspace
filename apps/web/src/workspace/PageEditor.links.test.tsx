// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PageEditor } from "./PageEditor.tsx";
import { fakeConnector } from "./testing.ts";

/**
 * Link cards' titles in the app (M1b PR 3, decision 0074): the page asks through `linkTitle`, the offer to show a
 * pasted link as a card, and the card's "Get title" button, none of which shows where the page can't ask.
 */

afterEach(cleanup);

type Node = { type: { name: string }; attrs: Record<string, unknown>; textContent: string };
type Mounted = {
  commands: { setTextSelection: (pos: number) => boolean };
  state: { doc: { child: (i: number) => Node; childCount: number } };
  view: { dom: HTMLElement; someProp: (name: string, f: (fn: (...args: unknown[]) => unknown) => unknown) => unknown; state: { doc: { slice: (a: number, b: number) => unknown } } };
};
const editorOf = () => (document.querySelector(".editor .ProseMirror") as unknown as { editor: Mounted }).editor;
const URL_ = "https://example.com/post";

/** A page with a card, or an empty paragraph, open and saved. */
function open({ linkTitle, card = false, readOnly = false }: { linkTitle?: (url: string) => Promise<string | null>; card?: boolean; readOnly?: boolean } = {}) {
  const { connect, made } = fakeConnector();
  render(<PageEditor pageId="p_links" connect={connect} {...(linkTitle === undefined ? {} : { linkTitle })} />);
  const conn = made[0]!;
  const fragment = conn.doc.getXmlFragment("body");
  conn.doc.transact(() => {
    if (card) {
      const el = new Y.XmlElement("linkCard");
      el.setAttribute("id", "b_card");
      el.setAttribute("url", URL_);
      fragment.insert(0, [el]);
    }
    const p = new Y.XmlElement("paragraph");
    p.setAttribute("id", "b_p");
    fragment.insert(fragment.length, [p]);
  });
  if (readOnly) conn.readOnly = true;
  act(() => conn.set("open", true));
  return conn;
}

function paste(text: string) {
  const editor = editorOf();
  const view = editor.view;
  const event = { clipboardData: { getData: (t: string) => (t === "text/plain" ? text : ""), files: [] }, preventDefault: () => {} };
  return act(() => view.someProp("handlePaste", (f) => f(view, event, view.state.doc.slice(0, 0))));
}

describe("positive", () => {
  it("offers to show a pasted link as a card, and fills the card's title in from the page's answer", async () => {
    const asked: string[] = [];
    open({ linkTitle: async (url) => (asked.push(url), "A post") });
    const lastText = () => {
      const doc = editorOf().state.doc;
      return doc.childCount;
    };
    act(() => void editorOf().commands.setTextSelection(1));
    paste(URL_);
    expect(lastText()).toBe(1);
    const offer = screen.getByRole("button", { name: "Show as card" });
    act(() => void fireEvent.click(offer));
    expect(screen.queryByRole("button", { name: "Show as card" })).toBeNull();
    await waitFor(() => expect(editorOf().state.doc.child(0).attrs).toMatchObject({ url: URL_, title: "A post" }));
    expect(asked).toEqual([URL_]);
    expect(document.querySelector(".link-card strong")!.textContent).toBe("A post");
  });

  it("gives an untitled card a Get title button that asks again", async () => {
    let answer: (title: string | null) => void = () => {};
    open({ card: true, linkTitle: () => new Promise((r) => (answer = r)) });
    expect(editorOf().view.dom.getAttribute("data-link-titles")).toBe("on");
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Get title" })));
    expect(screen.getByRole("button", { name: "Getting title…" })).toHaveProperty("disabled", true);
    await act(async () => answer(null));
    expect(screen.getByRole("button", { name: "No title found. Try again" })).toHaveProperty("disabled", false);
    act(() => void fireEvent.click(screen.getByRole("button", { name: "No title found. Try again" })));
    await act(async () => answer("Second try"));
    await waitFor(() => expect(editorOf().state.doc.child(0).attrs["title"]).toBe("Second try"));
    expect(screen.queryByRole("button", { name: /title/ })).toBeNull();
  });
});

describe("negative", () => {
  it("offers nothing and marks nothing where the page can't ask, as for a link's viewer: a pasted link is just a link", () => {
    open({ card: true });
    expect(editorOf().view.dom.hasAttribute("data-link-titles")).toBe(false);
    act(() => void editorOf().commands.setTextSelection(editorOf().state.doc.child(0).textContent.length + 2));
    paste(URL_);
    const linked = editorOf().view.dom.querySelector(`p a[href="${URL_}"]`);
    expect(linked?.textContent).toBe(URL_);
    expect(screen.queryByRole("button", { name: "Show as card" })).toBeNull();
    expect(document.querySelector("[aria-live='polite'].visually-hidden")).toBeNull();
  });

  it("asks nothing from a page this person may only read, even if the button is clicked", async () => {
    const asked: string[] = [];
    open({ card: true, readOnly: true, linkTitle: async (url) => (asked.push(url), "No") });
    expect(editorOf().view.dom.getAttribute("contenteditable")).toBe("false");
    act(() => void fireEvent.click(document.querySelector(".link-card-ask")!));
    await act(async () => {});
    expect(asked).toEqual([]);
    expect(editorOf().state.doc.child(0).attrs["title"]).toBeNull();
  });

  it("keeps the card's address when asking fails", async () => {
    open({ card: true, linkTitle: async () => Promise.reject(new Error("at most 30 link titles an hour")) });
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Get title" })));
    await screen.findByRole("button", { name: "No title found. Try again" });
    expect(editorOf().state.doc.child(0).attrs["title"]).toBeNull();
    expect(document.querySelector(".link-card strong")!.textContent).toBe("example.com");
  });
});

describe("edge cases", () => {
  it("offers a card for a link pasted into a new page's first paragraph, which has no id yet, says so to a screen reader, and takes Ctrl+Enter", async () => {
    const asked: string[] = [];
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_new" connect={connect} linkTitle={async (url) => (asked.push(url), null)} />);
    act(() => made[0]!.set("open", true));
    act(() => void editorOf().commands.setTextSelection(1));
    paste(URL_);
    expect(screen.getByRole("button", { name: "Show as card" }).getAttribute("aria-keyshortcuts")).toBe("Control+Enter Meta+Enter");
    expect(document.querySelector(".visually-hidden[aria-live='polite']")!.textContent).toMatch(/^Pasted a link\. Press (Ctrl\+Enter|⌘Enter) to show it as a card\.$/);
    act(() => void fireEvent.keyDown(editorOf().view.dom, { key: "Enter", ctrlKey: true, metaKey: true }));
    expect(editorOf().state.doc.child(0).type.name).toBe("linkCard");
    expect(document.querySelector(".visually-hidden[aria-live='polite']")!.textContent).toBe("");
    await waitFor(() => expect(asked).toEqual([URL_]));
  });

  it("keeps the offer, placed again, through a scroll", () => {
    open({ linkTitle: async () => null });
    act(() => void editorOf().commands.setTextSelection(1));
    paste(URL_);
    const before = screen.getByRole("button", { name: "Show as card" });
    act(() => void window.dispatchEvent(new Event("scroll")));
    expect(screen.getByRole("button", { name: "Show as card" })).toBe(before);
  });

  it("drops the offer on the next key", () => {
    open({ linkTitle: async () => null });
    act(() => void editorOf().commands.setTextSelection(1));
    paste(URL_);
    expect(screen.getByRole("button", { name: "Show as card" })).not.toBeNull();
    act(() => void fireEvent.keyDown(editorOf().view.dom, { key: "ArrowLeft" }));
    expect(screen.queryByRole("button", { name: "Show as card" })).toBeNull();
  });

  it("asks through the latest linkTitle without remounting the page when only the function changes", async () => {
    const { connect, made } = fakeConnector();
    const asked: string[] = [];
    const first = async () => (asked.push("first"), null);
    const second = async () => (asked.push("second"), "From second");
    const view = render(<PageEditor pageId="p_links" connect={connect} linkTitle={first} />);
    const conn = made[0]!;
    conn.doc.transact(() => {
      const el = new Y.XmlElement("linkCard");
      el.setAttribute("id", "b_card");
      el.setAttribute("url", URL_);
      conn.doc.getXmlFragment("body").insert(0, [el]);
    });
    act(() => conn.set("open", true));
    view.rerender(<PageEditor pageId="p_links" connect={connect} linkTitle={second} />);
    expect(made).toHaveLength(1);
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Get title" })));
    await waitFor(() => expect(editorOf().state.doc.child(0).attrs["title"]).toBe("From second"));
    expect(asked).toEqual(["second"]);
  });
});
