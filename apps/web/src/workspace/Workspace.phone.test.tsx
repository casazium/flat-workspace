// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { menuOf, offeredBeside, pick, pickNow, signOut } from "../ui/testing.ts";
import { ApiError, type Page, type PageVersion, type VersionBody } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The workspace on a phone (M1b PR 5; docs/design/m1b-workspace.md, "Phones"): the page list is a drawer, open where
 * nothing else is shown and closed on a page; the comments and history are full-height sheets.
 */

/** A window whose width can be changed: `matches` follows `narrow`, and listeners hear each change. */
let narrow = true;
const listeners = new Set<() => void>();
const resize = (to: boolean) =>
  act(() => {
    narrow = to;
    for (const l of listeners) l();
  });
beforeEach(() => {
  narrow = true;
  listeners.clear();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        media: query,
        get matches() {
          return query === "(max-width: 720px)" ? narrow : false;
        },
        addEventListener: (_: string, l: () => void) => void listeners.add(l),
        removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PAGES = () => [page({ id: "p_a", title: "Alpha", sortKey: "a1" }), page({ id: "p_b", title: "Beta", sortKey: "a2" })];
const VERSION: PageVersion = { id: "v_1", takenAt: "2026-12-01T10:00:00.000Z", kind: "edits", title: "Alpha", authors: [] };
const BODY: VersionBody = { ...VERSION, doc: { type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "Once" }] }] } };

function setup({ path = "/", hash = "", pages = PAGES(), synced = true }: { path?: string; hash?: string; pages?: Page[]; synced?: boolean } = {}) {
  const { api, rows } = fakeWorld(pages, { ...ACCOUNT, features: ["workspaces"] }, { synced });
  Object.assign(api, { versions: async () => ({ versions: [VERSION], more: false }), version: async () => BODY });
  const visited: string[] = [];
  let rendered: ReturnType<typeof render>;
  const view = (at: string) => (
    <Workspace
      api={api}
      connect={fakeConnector().connect}
      rows={rows}
      path={at}
      hash={hash}
      navigate={(p) => {
        visited.push(p);
        rendered.rerender(view(p));
      }}
    />
  );
  rendered = render(view(path));
  return { api, rows, visited };
}
const list = () => screen.getByRole("navigation", { name: "Pages", hidden: true });
const opener = () => screen.getByRole("button", { name: /^Pages/, hidden: true });
const isOpen = () => list().classList.contains("open");
const main = () => document.querySelector("main.main")!;
const loaded = () => screen.findByRole("link", { name: "Alpha", hidden: true });
/** A thread on Alpha, as the device has it once synced. */
const thread = (rows: ReturnType<typeof setup>["rows"]) =>
  act(() =>
    rows.latest().batch(() => {
      rows.latest().put("comment_thread", { id: "t_1", page_id: "p_a", workspace_id: "w_1", block_id: "b_2", anchor_start: null, anchor_end: null, quote: "Second", resolved_at: null, created_by: "u_1", created_at: "2026-12-12T10:00:00Z" });
      rows.latest().put("comment", { id: "c_1", thread_id: "t_1", page_id: "p_a", workspace_id: "w_1", author_id: "u_1", body: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Why?" }] }] }), created_at: "2026-12-12T10:00:00Z" });
    }),
  );
const sheet = () => document.getElementById("page-sheet")!;

describe("positive", () => {
  it("opens the page list over the workspace where no page is open, and closes it on the page chosen", async () => {
    const s = setup();
    fireEvent.click(await loaded());
    expect(s.visited).toEqual(["/p/p_a"]);
    await screen.findByLabelText("Page title");
    expect(isOpen()).toBe(false);
    expect(list().hasAttribute("inert")).toBe(true);
    expect(main().hasAttribute("inert")).toBe(false);
    expect(opener().getAttribute("aria-expanded")).toBe("false");
  });

  it("starts open at the workspace's start, with the page behind it out of reach", async () => {
    setup();
    await loaded();
    expect(isOpen()).toBe(true);
    expect(list().hasAttribute("inert")).toBe(false);
    expect(main().hasAttribute("inert")).toBe(true);
    expect(document.querySelector(".scrim")).not.toBeNull();
    expect(opener().getAttribute("aria-expanded")).toBe("true");
  });

  it("opens from its button on a page, taking the keyboard, and gives it back to the button when closed", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    expect(isOpen()).toBe(false);
    fireEvent.click(opener());
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(list());
    fireEvent.click(within(list()).getByRole("button", { name: "Close the page list" }));
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(opener());
  });

  it("closes with Escape and with a tap beside it", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(opener());
    fireEvent.keyDown(list(), { key: "Escape" });
    expect(isOpen()).toBe(false);
    fireEvent.click(opener());
    fireEvent.click(document.querySelector(".scrim")!);
    expect(isOpen()).toBe(false);
  });

  it("shows the comments as a sheet from the page's Comments button, and closes it", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    const sheet = document.getElementById("page-sheet")!;
    expect(sheet.hidden).toBe(true);
    expect(sheet.getAttribute("role")).toBe("dialog");
    // The comments are there, hidden, drawing their threads in the page.
    expect(within(sheet).getByRole("complementary", { name: "Comments", hidden: true })).toBeTruthy();
    const button = screen.getByRole("button", { name: "Comments" });
    fireEvent.click(button);
    expect(sheet.hidden).toBe(false);
    expect(sheet.getAttribute("aria-label")).toBe("Comments");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(sheet);
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(sheet.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("shows the history as a sheet, the version chosen in the page's place, and the list again from All versions", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    pickNow("History");
    const sheet = document.getElementById("page-sheet")!;
    expect(sheet.hidden).toBe(false);
    expect(sheet.getAttribute("aria-label")).toBe("History");
    // History has its own Close; the sheet adds none.
    expect(within(sheet).getAllByRole("button", { name: "Close" })).toHaveLength(1);
    fireEvent.click(await within(sheet).findByRole("button", { name: /2026/ }));
    await screen.findByRole("region", { name: "Old version" });
    expect(sheet.hidden).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "All versions" }));
    expect(sheet.hidden).toBe(false);
    expect(screen.queryByRole("region", { name: "Old version" })).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(sheet.hidden).toBe(true);
    expect(offeredBeside("History")).toContain("History");
  });
});

describe("negative", () => {
  it("has no drawer or sheet at a desktop's width", async () => {
    narrow = false;
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    expect(list().className).toBe("sidebar");
    expect(list().hasAttribute("inert")).toBe(false);
    expect(screen.queryByRole("button", { name: /^Pages/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close the page list" })).toBeNull();
    const beside = document.getElementById("page-sheet")!;
    expect([beside.className, beside.hidden, beside.getAttribute("role")]).toEqual(["beside", true, null]);
  });

  it("isn't opened over search or the template picker, which open over the page", async () => {
    setup();
    await loaded();
    fireEvent.click(within(list()).getByRole("button", { name: /^Search/ }));
    expect(isOpen()).toBe(false);
    expect(main().hasAttribute("inert")).toBe(false);
    await screen.findByRole("dialog", { name: "Search" });
    fireEvent.keyDown(within(screen.getByRole("dialog", { name: "Search" })).getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());
    expect(isOpen()).toBe(true);
    pickNow("From a template");
    expect(isOpen()).toBe(false);
    expect(screen.getByRole("dialog", { name: "Start a page" })).toBeTruthy();
  });

  it("isn't opened over an empty workspace's templates, which are its start", async () => {
    setup({ pages: [] });
    await screen.findByRole("region", { name: "Start a page" });
    expect(isOpen()).toBe(false);
    expect(main().hasAttribute("inert")).toBe(false);
  });

  it("shows a refusal in the drawer while it's open, and on the page once it's closed", async () => {
    const s = setup();
    await loaded();
    // Something done from the drawer that fails: a sign-out the server refuses.
    s.api.signOut = () => Promise.reject(new ApiError(503, "The server is busy"));
    signOut();
    const alert = await within(list()).findByRole("alert");
    expect(alert.textContent).toMatch(/busy/);
    fireEvent.click(within(list()).getByRole("button", { name: "Close the page list" }));
    expect(within(main() as HTMLElement).getByRole("alert").textContent).toMatch(/busy/);
  });
});

describe("edge cases", () => {
  it("follows the window across the width: a phone turned or a window narrowed", async () => {
    narrow = false;
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    expect(list().className).toBe("sidebar");
    resize(true);
    expect(list().className).toBe("sidebar drawer");
    expect(list().hasAttribute("inert")).toBe(true);
    resize(false);
    expect(list().className).toBe("sidebar");
    expect(list().hasAttribute("inert")).toBe(false);
  });

  it("keeps a comment being written when the window changes width", async () => {
    narrow = false;
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    const panel = screen.getByRole("complementary", { name: "Comments" });
    resize(true);
    // Beside the page, and not a sheet that would cover it.
    expect(sheet().hidden).toBe(true);
    expect(screen.getByRole("complementary", { name: "Comments", hidden: true })).toBe(panel);
  });

  it("hands the drawer back to the place on every move: closed after a page, open again at the start", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(opener());
    fireEvent.click(within(list()).getByRole("link", { name: "Beta" }));
    await waitFor(() => expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Beta"));
    expect(isOpen()).toBe(false);
    // Closed by hand at the start, it stays closed until the reader moves.
    pickNow("Move to trash");
    await waitFor(() => expect(isOpen()).toBe(true));
    fireEvent.keyDown(list(), { key: "Escape" });
    expect(isOpen()).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(isOpen()).toBe(false);
  });

  it("opens the comments sheet for a notification's thread", async () => {
    setup({ path: "/p/p_a", hash: "#thread=t_1" });
    await screen.findByLabelText("Page title");
    await waitFor(() => expect(document.getElementById("page-sheet")!.hidden).toBe(false));
  });

  it("closes either sheet with Escape: the comments, and the history, which it leaves", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    const sheet = document.getElementById("page-sheet")!;
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(sheet.hidden).toBe(true);
    pickNow("History");
    expect(sheet.getAttribute("aria-label")).toBe("History");
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(sheet.hidden).toBe(true);
    expect(offeredBeside("History")).toContain("History");
    expect(within(sheet).queryByRole("complementary", { name: "Page history", hidden: true })).toBeNull();
  });

  it("goes from an old version to the comments with the Comments button, leaving history", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    pickNow("History");
    const sheet = document.getElementById("page-sheet")!;
    fireEvent.click(await within(sheet).findByRole("button", { name: /2026/ }));
    await screen.findByRole("region", { name: "Old version" });
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    expect(screen.queryByRole("region", { name: "Old version" })).toBeNull();
    expect(sheet.hidden).toBe(false);
    expect(sheet.getAttribute("aria-label")).toBe("Comments");
    // Out of reach behind the sheet, the page's menu won't open.
    expect(offeredBeside("History")).toEqual([]);
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(offeredBeside("History")).toContain("History");
  });

  it("closes a notification's sheet with the first Close, once its thread has been chosen", async () => {
    const s = setup({ path: "/p/p_a", hash: "#thread=t_1" });
    await screen.findByLabelText("Page title");
    thread(s.rows);
    await within(sheet()).findByText("Why?");
    await waitFor(() => expect(sheet().hidden).toBe(false));
    fireEvent.click(within(sheet()).getByRole("button", { name: "Close" }));
    expect(sheet().hidden).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(sheet().hidden).toBe(true);
  });

  it("says on the Pages button what waits in the closed drawer: unread notifications", async () => {
    const s = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    expect(opener().getAttribute("aria-label")).toBe("Pages");
    expect(opener().querySelector(".news")).toBeNull();
    act(() => s.rows.latest().put("notification", { id: "n_1", workspace_id: "w_1", page_id: "p_b", kind: "mention", thread_id: null, block_id: null, actor_id: null, excerpt: "Hi", created_at: "2026-12-12T10:00:00Z", read_at: null }));
    await waitFor(() => expect(opener().getAttribute("aria-label")).toBe("Pages, 1 unread"));
    expect(opener().querySelector(".news")).not.toBeNull();
  });

  it("keeps the sheet open when Escape drops what's typed in a reply", async () => {
    const s = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    thread(s.rows);
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    fireEvent.click(await within(sheet()).findByRole("button", { name: "Reply" }));
    const reply = within(sheet()).getByLabelText("Reply");
    fireEvent.change(reply, { target: { value: "Because" } });
    fireEvent.keyDown(reply, { key: "Escape" });
    expect(sheet().hidden).toBe(false);
    expect(within(sheet()).queryByLabelText("Reply")).toBeNull();
    // The form is gone and its button has the keyboard: now Escape is the sheet's.
    const button = within(sheet()).getByRole("button", { name: "Reply" });
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: "Escape" });
    expect(sheet().hidden).toBe(true);
  });

  it("puts the page and its bar out of reach behind a sheet or a dialog, and back after", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    const bar = document.querySelector(".phone-bar")!;
    const header = document.querySelector(".page-view header")!;
    const text = document.querySelector(".page-text")!;
    const behind = () => [bar, header, text].map((e) => e.hasAttribute("inert"));
    expect(behind()).toEqual([false, false, false]);
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    expect(behind()).toEqual([true, true, true]);
    fireEvent.click(within(sheet()).getByRole("button", { name: "Close" }));
    expect(behind()).toEqual([false, false, false]);
    pickNow("Move");
    await screen.findByRole("dialog", { name: /^Move/ });
    expect(behind()).toEqual([true, true, true]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(behind()).toEqual([false, false, false]);
    fireEvent.click(screen.getByRole("button", { name: "Pages" }));
    await pick("New workspace…");
    await screen.findByRole("dialog", { name: "New workspace" });
    expect(behind()).toEqual([true, true, true]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(behind()).toEqual([false, false, false]);
  });

  it("gives the keyboard back: to the page's actions when history closes, to All versions when a version is shown", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    const actions = menuOf("History")!;
    pickNow("History");
    fireEvent.click(await within(sheet()).findByRole("button", { name: /2026/ }));
    await screen.findByRole("region", { name: "Old version" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "All versions" }));
    fireEvent.click(screen.getByRole("button", { name: "All versions" }));
    expect(document.activeElement).toBe(sheet());
    fireEvent.click(within(sheet()).getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(actions);
  });

  it("gives the keyboard to the Pages button when a link followed in the drawer closes it", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(opener());
    const beta = within(list()).getByRole("link", { name: "Beta" });
    beta.focus();
    fireEvent.click(beta);
    // Inert takes the keyboard from the link; happy-dom doesn't, so it's taken here as a browser would.
    beta.blur();
    await waitFor(() => expect(document.activeElement).toBe(opener()));
  });

  it("says on the Pages button that something couldn't be saved, which the closed drawer lists", async () => {
    const s = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    await act(() =>
      s.rows.latest().refuse([{ id: "o1", table: "favorite", rowId: "u_1:p_a", op: "PUT", data: {}, status: "rejected:too_large", reason: null, at: "2026-12-12T00:00:00Z" }]),
    );
    await waitFor(() => expect(opener().getAttribute("aria-label")).toBe("Pages, couldn't save"));
    expect(opener().querySelector(".news")).not.toBeNull();
  });

  it("closes a drawer opened by its button once the window goes wide and comes back narrow", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(opener());
    expect(isOpen()).toBe(true);
    resize(false);
    resize(true);
    expect(isOpen()).toBe(false);
  });

  it("closes the drawer when the link of the page already open is tapped, though nothing moves", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(opener());
    expect(isOpen()).toBe(true);
    fireEvent.click(within(list()).getByRole("link", { name: "Alpha" }));
    expect(isOpen()).toBe(false);
    expect(main().hasAttribute("inert")).toBe(false);
  });

  it("leaves the page in reach when Move can't read the pages inside it, and no dialog is drawn", async () => {
    const s = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    s.rows.latest().subtree = async () => Promise.reject(new Error("disk"));
    pickNow("Move");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Can't read the pages inside this one. Reload the page to try again."));
    expect(screen.queryByRole("dialog", { name: /^Move/ })).toBeNull();
    expect(document.querySelector(".page-view header")!.hasAttribute("inert")).toBe(false);
    expect(document.querySelector(".phone-bar")!.hasAttribute("inert")).toBe(false);
  });

  it("keeps the drawer closed until the first sync, so an empty workspace's templates don't pull it from under a finger", async () => {
    const s = setup({ pages: [], synced: false });
    await screen.findByRole("button", { name: /^Pages/, hidden: true });
    expect(isOpen()).toBe(false);
    act(() => s.rows.latest().finishSync());
    await screen.findByRole("region", { name: "Start a page" });
    expect(isOpen()).toBe(false);
  });

  it("opens the drawer once the first sync finds pages", async () => {
    const s = setup({ synced: false });
    await screen.findByRole("button", { name: /^Pages/, hidden: true });
    expect(isOpen()).toBe(false);
    act(() => s.rows.latest().finishSync());
    await waitFor(() => expect(isOpen()).toBe(true));
  });

  it("leaves Escape inside the drawer's own controls to them", async () => {
    setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(opener());
    const search = within(list()).getByRole("button", { name: /^Search/ });
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    event.preventDefault();
    search.dispatchEvent(event);
    expect(isOpen()).toBe(true);
  });
});
