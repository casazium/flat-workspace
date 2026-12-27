// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { FakeRows } from "../rows/testing.ts";
import { pick, pickNow, signOut } from "../ui/testing.ts";
import type { Account, Page } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { TRASH_PATH, Workspace } from "./Workspace.tsx";

/** The interface's last polish (decision 0131): comments beside a page only when it has some or they're asked for, the trash as a screen, and what the browser's tab says. */

let narrow = false;
const listeners = new Set<() => void>();
const resize = (to: boolean) =>
  act(() => {
    narrow = to;
    for (const l of listeners) l();
  });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  narrow = false;
  listeners.clear();
});

const PAGES = () => [page({ id: "p_a", title: "Alpha", sortKey: "a1" }), page({ id: "p_b", title: "Beta", sortKey: "a2" })];
const role = (r: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: r }] });
type Options = { path?: string; pages?: Page[]; synced?: boolean; account?: Account | null; before?: (rows: FakeRows) => void };
function setup({ path = "/p/p_a", pages = PAGES(), synced = true, account = ACCOUNT, before }: Options = {}) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    () =>
      ({
        get matches() {
          return narrow;
        },
        addEventListener: (_: string, l: () => void) => void listeners.add(l),
        removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
      }) as unknown as MediaQueryList,
  );
  const { api, rows } = fakeWorld(pages, account, { synced });
  Object.assign(api, { versions: async () => ({ versions: [], more: false }) });
  if (before !== undefined) {
    const open = rows.open.bind(rows);
    vi.spyOn(rows, "open").mockImplementation((...args) => {
      const opened = open(...args);
      before(rows.latest());
      return opened;
    });
  }
  const { connect, made } = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => {
    const [pathname, hash] = at.split("#");
    return <Workspace api={api} connect={connect} rows={rows} path={pathname!} hash={hash === undefined ? "" : `#${hash}`} navigate={(p) => visited.push(p)} />;
  };
  const rendered = render(view(path));
  return { api, rows, made, visited, go: (at: string) => rendered.rerender(view(at)) };
}
const addThread = (rows: FakeRows, id = "t_1", { pageId = "p_a", resolved = null as string | null } = {}) =>
  rows.batch(() => {
    rows.put("comment_thread", { id, page_id: pageId, workspace_id: "w_1", block_id: "b_2", anchor_start: null, anchor_end: null, quote: "Second", resolved_at: resolved, created_by: "u_1", created_at: "2026-12-12T10:00:00Z" });
    rows.put("comment", { id: `c_${id}`, thread_id: id, page_id: pageId, workspace_id: "w_1", author_id: "u_1", body: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Why?" }] }] }), created_at: "2026-12-12T10:00:00Z" });
  });
/** When a page went to the trash: by this device's clock, and by the server's, which is the one kept. */
const HERE = "2026-12-01T00:00:00.000Z";
const SERVER = "2026-12-01T00:00:00.480Z";
const EARLIER = "2026-11-01T00:00:00.000Z";
/** "Old" with "Inner" inside it, gone at the times given. */
const insidePages = (old: string | null, inner: string | null) => [...PAGES(), page({ id: "p_old", title: "Old", sortKey: "a3", trashedAt: old }), page({ id: "p_in", title: "Inner", parentId: "p_old", trashedAt: inner })];
const inOld = (rows: FakeRows, id: string, title: string, parent: string | null, trashed_at: string | null) =>
  rows.put("page", { id, workspace_id: "w_1", scope: "workspace", title, icon: null, parent_id: parent, sort_key: "a3", trashed_at, created_by: "u_1" });
/** What the server sends once it has the trash: the page and what is inside it, at its own time. */
const trashedByServer = (rows: FakeRows) => rows.batch(() => (inOld(rows, "p_old", "Old", null, SERVER), inOld(rows, "p_in", "Inner", "p_old", SERVER)));
/** The server has the restore, and what comes back with it isn't on the device yet. A page of its own shows the rows were read again. */
const serverHas = async (rows: FakeRows) => {
  act(() => rows.batch(() => (rows.queue.splice(0), rows.put("page", { id: "p_c", workspace_id: "w_1", scope: "workspace", title: "Gamma", icon: null, parent_id: null, sort_key: "a9", trashed_at: null, created_by: "u_2" }))));
  await screen.findByRole("link", { name: "Gamma" });
};
/** Every page the trash lists from now on, however briefly. */
const seenLines = () => {
  const seen = new Set<string>();
  const look = () => document.querySelectorAll(".trash li strong").forEach((el) => seen.add(el.textContent!));
  look();
  const watch = new MutationObserver(look);
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => (look(), watch.disconnect(), [...seen]);
};
const titled = (name: string) => waitFor(() => expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe(name));
const beside = () => document.getElementById("page-sheet")!;
const button = () => screen.getByRole("button", { name: /^Comments/ });
const wide = () => document.querySelector(".page-body")!.className === "page-body";
const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
const tab = (name: string) => waitFor(() => expect(document.title).toBe(name));

describe("positive", () => {
  it("gives a page without comments the whole width, and shows and hides them with the header's button", async () => {
    setup();
    await titled("Alpha");
    await settled();
    expect([beside().hidden, wide(), button().getAttribute("aria-expanded"), button().getAttribute("aria-label")]).toEqual([true, true, "false", "Comments"]);
    fireEvent.click(button());
    expect([beside().hidden, wide(), button().getAttribute("aria-expanded")]).toEqual([false, false, "true"]);
    expect(within(beside()).getByText(/^No comments yet/)).toBeTruthy();
    fireEvent.click(button());
    expect([beside().hidden, wide()]).toEqual([true, true]);
  });

  it("opens a page that has open comments with them beside it, and counts them on the button", async () => {
    setup({ before: (rows) => (addThread(rows, "t_1"), addThread(rows, "t_2"), addThread(rows, "t_3", { resolved: "2026-12-12T11:00:00Z" })) });
    await titled("Alpha");
    await waitFor(() => expect(beside().hidden).toBe(false));
    expect(button().getAttribute("aria-label")).toBe("Comments, 2 open");
    expect(button().textContent).toBe("2");
  });

  it("opens them for a notification's thread, resolved or not", async () => {
    setup({ path: "/p/p_a#thread=t_1", before: (rows) => addThread(rows, "t_1", { resolved: "2026-12-12T11:00:00Z" }) });
    await titled("Alpha");
    await waitFor(() => expect(beside().hidden).toBe(false));
    expect(button().getAttribute("aria-label")).toBe("Comments");
  });

  it("has history in their place, and goes back to how they were", async () => {
    setup();
    await titled("Alpha");
    await settled();
    await pick("History");
    await screen.findByRole("heading", { name: "History" });
    expect([beside().hidden, button().getAttribute("aria-expanded")]).toEqual([false, "false"]);
    pickNow("Close history");
    await waitFor(() => expect(beside().hidden).toBe(true));
    // From history, the button goes to the comments rather than closing what is there.
    await pick("History");
    await screen.findByRole("heading", { name: "History" });
    fireEvent.click(button());
    expect(await screen.findByRole("complementary", { name: "Comments" })).toBeTruthy();
    expect(beside().hidden).toBe(false);
  });

  it("titles the tab with what is open", async () => {
    const { go } = setup();
    await tab("Alpha · Decklepad");
    go("/p/p_b");
    await tab("Beta · Decklepad");
    go("/");
    await tab("Studio · Decklepad");
    go("/inbox");
    await tab("Inbox · Decklepad");
    go(TRASH_PATH);
    await tab("Trash · Decklepad");
    go("/import");
    await tab("Import · Decklepad");
  });

  it("puts a page back from the trash, says so, and opens it", async () => {
    const trashedAt = "2026-12-01T00:00:00.000Z";
    const { rows, visited } = setup({ path: TRASH_PATH, pages: [...PAGES(), page({ id: "p_old", title: "Old", trashedAt }), page({ id: "p_in", title: "Inner", parentId: "p_old", trashedAt })] });
    const list = await screen.findByRole("list", { name: "Pages in the trash" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.textContent).toContain("With 1 page inside");
    fireEvent.click(within(list).getByRole("button", { name: "Restore Old" }));
    fireEvent.click(await screen.findByRole("link", { name: "Open it" }));
    expect(visited).toEqual(["/p/p_old"]);
    expect(screen.getByText("The trash is empty.")).toBeTruthy();
    expect(rows.latest().queue).toEqual([{ op: "PATCH", id: "p_old" }]);
    // The server has the restore, and what it brought back with it hasn't come yet: no line of its own flashes by.
    act(() => rows.latest().batch(() => (rows.latest().queue.splice(0), rows.latest().put("page", { id: "p_c", workspace_id: "w_1", scope: "workspace", title: "Gamma", icon: null, parent_id: null, sort_key: "a9", trashed_at: null, created_by: "u_2" }))));
    await screen.findByRole("link", { name: "Gamma" });
    expect(screen.getByText("The trash is empty.")).toBeTruthy();
  });

  it("lists nothing inside a page put back just as the server's time for it arrives, and gives the heading the keyboard", async () => {
    const { rows } = setup({ path: TRASH_PATH, pages: insidePages(HERE, null) });
    const restore = await screen.findByRole("button", { name: "Restore Old" });
    const lines = seenLines();
    restore.focus();
    // The server's time is on the device, and the screen hasn't been drawn with it.
    await act(async () => {
      trashedByServer(rows.latest());
      fireEvent.click(restore);
    });
    await screen.findByText("The trash is empty.");
    await serverHas(rows.latest());
    expect(lines()).toEqual(["Old"]);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Trash" }));
  });

  it("lists nothing inside a page brought back with Undo, when the trash is opened next", async () => {
    const { rows, go } = setup({ path: "/p/p_old", pages: insidePages(null, null) });
    await titled("Old");
    await pick("Move to trash");
    const undo = await screen.findByRole("button", { name: "Undo" });
    act(() => rows.latest().batch(() => (rows.latest().queue.splice(0), trashedByServer(rows.latest()))));
    await act(async () => void fireEvent.click(undo));
    go(TRASH_PATH);
    await screen.findByText("The trash is empty.");
    const lines = seenLines();
    await serverHas(rows.latest());
    expect(lines()).toEqual([]);
    expect(screen.getByText("The trash is empty.")).toBeTruthy();
  });
});

describe("negative", () => {
  it("doesn't open them for resolved comments alone, or another page's", async () => {
    setup({ before: (rows) => (addThread(rows, "t_1", { resolved: "2026-12-12T11:00:00Z" }), addThread(rows, "t_2", { pageId: "p_b" })) });
    await titled("Alpha");
    await settled();
    expect([beside().hidden, button().getAttribute("aria-label")]).toEqual([true, "Comments"]);
  });

  it("never names a Private page in the tab, which the browser keeps in its history", async () => {
    setup({ pages: [], before: (rows) => rows.put("page", { id: "p_a", workspace_id: "w_1", scope: "private", title: "Leaving in May", icon: null, parent_id: null, sort_key: "a1", trashed_at: null, created_by: "u_1" }) });
    await titled("Leaving in May");
    await tab("Private page · Decklepad");
  });

  it("says a restore that couldn't be made failed, and keeps the page listed", async () => {
    const { rows } = setup({ path: TRASH_PATH, pages: [...PAGES(), page({ id: "p_old", title: "Old", trashedAt: "2026-12-01T00:00:00.000Z" })] });
    const restore = await screen.findByRole("button", { name: "Restore Old" });
    rows.latest().failNextWrite();
    fireEvent.click(restore);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore Old" })).toBeTruthy();
    expect(screen.queryByText(/is back/)).toBeNull();
  });

  it("takes the open page's name out of the tab on signing out", async () => {
    setup();
    await tab("Alpha · Decklepad");
    signOut();
    await tab("Sign in · Decklepad");
  });

  it("says a page that isn't there by the app's name alone", async () => {
    setup({ path: "/p/p_missing" });
    await screen.findByText(/This page isn't in the workspace/);
    await tab("Decklepad");
  });
});

describe("edge cases", () => {
  it("lists what had gone before the page it's in, once that page is back", async () => {
    const { rows } = setup({ path: TRASH_PATH, pages: insidePages(SERVER, EARLIER) });
    fireEvent.click(await screen.findByRole("button", { name: "Restore Old" }));
    await waitFor(() => expect(rows.latest().queue).toHaveLength(1));
    await serverHas(rows.latest());
    expect(within(await screen.findByRole("list", { name: "Pages in the trash" })).getAllByRole("listitem").map((li) => li.querySelector("strong")!.textContent)).toEqual(["Inner"]);
  });

  it("still leaves out what's inside a page put back, trashed again and brought back before the first restore has come back", async () => {
    const { rows, go } = setup({ path: TRASH_PATH, pages: insidePages(SERVER, SERVER) });
    fireEvent.click(await screen.findByRole("button", { name: "Restore Old" }));
    await screen.findByText("The trash is empty.");
    go("/p/p_old");
    await titled("Old");
    await pick("Move to trash");
    const undo = await screen.findByRole("button", { name: "Undo" });
    await act(async () => void fireEvent.click(undo));
    await waitFor(() => expect(rows.latest().queue).toHaveLength(3));
    go(TRASH_PATH);
    await screen.findByText("The trash is empty.");
    const lines = seenLines();
    await serverHas(rows.latest());
    expect(lines()).toEqual([]);
  });

  it("still knows when a page went if it's put back twice", async () => {
    const { rows, go } = setup({ path: "/p/p_old", pages: insidePages(null, null) });
    await titled("Old");
    await pick("Move to trash");
    const undo = await screen.findByRole("button", { name: "Undo" });
    act(() => rows.latest().batch(() => (rows.latest().queue.splice(0), trashedByServer(rows.latest()))));
    await act(async () => (fireEvent.click(undo), fireEvent.click(undo)));
    go(TRASH_PATH);
    await screen.findByText("The trash is empty.");
    const lines = seenLines();
    await serverHas(rows.latest());
    expect(lines()).toEqual([]);
  });

  it("doesn't move the text when the first comment arrives while the page is being read: the button counts it", async () => {
    const { rows } = setup();
    await titled("Alpha");
    await settled();
    act(() => addThread(rows.latest()));
    await waitFor(() => expect(button().getAttribute("aria-label")).toBe("Comments, 1 open"));
    await settled();
    expect(beside().hidden).toBe(true);
  });

  it("waits for the first sync before deciding there are none", async () => {
    const { rows } = setup({ synced: false });
    await waitFor(() => expect(rows.made).toHaveLength(1));
    act(() => rows.latest().batch(() => rows.latest().put("page", { id: "p_a", workspace_id: "w_1", scope: "workspace", title: "Alpha", icon: null, parent_id: null, sort_key: "a1", trashed_at: null, created_by: "u_2" })));
    await titled("Alpha");
    await settled();
    expect(beside().hidden).toBe(true);
    act(() => addThread(rows.latest()));
    await waitFor(() => expect(beside().hidden).toBe(false));
  });

  it("stays closed once closed, whatever arrives, and decides afresh on the next page", async () => {
    const { rows, go } = setup({ before: (rows) => (addThread(rows, "t_1"), addThread(rows, "t_b", { pageId: "p_b" })) });
    await titled("Alpha");
    await waitFor(() => expect(beside().hidden).toBe(false));
    fireEvent.click(button());
    act(() => addThread(rows.latest(), "t_2"));
    await waitFor(() => expect(button().getAttribute("aria-label")).toBe("Comments, 2 open"));
    expect(beside().hidden).toBe(true);
    go("/p/p_b");
    await titled("Beta");
    await waitFor(() => expect(beside().hidden).toBe(false));
  });

  it("doesn't cover a page with a sheet when the window narrows, and keeps a phone's open one beside it when it widens", async () => {
    setup({ before: (rows) => addThread(rows) });
    await titled("Alpha");
    await waitFor(() => expect(beside().hidden).toBe(false));
    resize(true);
    expect([beside().className, beside().hidden]).toEqual(["sheet", true]);
    fireEvent.click(button());
    expect(beside().hidden).toBe(false);
    resize(false);
    expect([beside().className, beside().hidden]).toEqual(["beside", false]);
    // Closed on the wide window, it isn't waiting over the page when it's narrow again.
    fireEvent.click(button());
    expect(beside().hidden).toBe(true);
    resize(true);
    expect(beside().hidden).toBe(true);
  });

  it("opens a notification's thread once, not again each time the window changes width", async () => {
    setup({ path: "/p/p_a#thread=t_1", before: (rows) => addThread(rows) });
    await titled("Alpha");
    await waitFor(() => expect(beside().hidden).toBe(false));
    resize(true);
    expect(beside().hidden).toBe(true);
    resize(false);
    fireEvent.click(button());
    resize(true);
    resize(false);
    expect(beside().hidden).toBe(true);
  });

  it("keeps what is being written in a phone's sheet in sight and under the keyboard as it's turned", async () => {
    narrow = true;
    const { made, rows } = setup();
    await titled("Alpha");
    act(() => addThread(rows.latest()));
    // As a tap does: the sheet, closing, gives the keyboard back to it.
    button().focus();
    fireEvent.click(await screen.findByRole("button", { name: "Comments, 1 open" }));
    fireEvent.click(await within(beside()).findByRole("button", { name: "Reply" }));
    const box = within(beside()).getByLabelText("Reply") as HTMLTextAreaElement;
    box.focus();
    fireEvent.change(box, { target: { value: "Because" } });
    resize(false);
    expect(beside().hidden).toBe(false);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("Because");
    expect(made).toHaveLength(1);
  });

  it("keeps a phone's open sheet beside the page as it's turned, even with no comments yet", async () => {
    narrow = true;
    setup();
    await titled("Alpha");
    fireEvent.click(button());
    resize(false);
    await settled();
    expect([beside().className, beside().hidden]).toEqual(["beside", false]);
  });

  it("doesn't open beside the text for someone already writing in it when the threads are first known", async () => {
    const { rows, made } = setup({ synced: false, before: (r) => r.put("page", { id: "p_a", workspace_id: "w_1", scope: "workspace", title: "Alpha", icon: null, parent_id: null, sort_key: "a1", trashed_at: null, created_by: "u_2" }) });
    await titled("Alpha");
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.set("open", true));
    const text = await waitFor(() => document.querySelector<HTMLElement>(".editor .ProseMirror")!);
    act(() => text.focus());
    act(() => addThread(rows.latest()));
    await waitFor(() => expect(button().getAttribute("aria-label")).toBe("Comments, 1 open"));
    await settled();
    expect(beside().hidden).toBe(true);
  });

  it("goes from history to open comments with one press of the button", async () => {
    setup({ before: (rows) => addThread(rows) });
    await titled("Alpha");
    await waitFor(() => expect(beside().hidden).toBe(false));
    await pick("History");
    await screen.findByRole("heading", { name: "History" });
    fireEvent.click(button());
    expect(await screen.findByRole("complementary", { name: "Comments" })).toBeTruthy();
    expect(beside().hidden).toBe(false);
  });

  it("leaves a phone's page list closed over the trash of a workspace with pages", async () => {
    narrow = true;
    setup({ path: TRASH_PATH });
    expect(await screen.findByText("The trash is empty.")).toBeTruthy();
    await settled();
    expect(screen.getByRole("navigation", { name: "Pages", hidden: true }).classList.contains("open")).toBe(false);
  });

  it("doesn't start the templates from the trash: a workspace whose page came back shows its start", async () => {
    const { go } = setup({ path: TRASH_PATH, account: role("owner"), pages: [page({ id: "p_old", title: "Old", trashedAt: "2026-12-01T00:00:00.000Z" })] });
    fireEvent.click(await screen.findByRole("button", { name: "Restore Old" }));
    await screen.findByText("The trash is empty.");
    go("/");
    expect(await screen.findByText("Pick a page, or create a new one.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Start a page" })).toBeNull();
  });

  it("leaves someone where they went while a page's move to the trash was still being written", async () => {
    const { rows, visited, go } = setup();
    await titled("Alpha");
    await waitFor(() => expect(rows.made).toHaveLength(1));
    const trash = rows.latest().writes.trash;
    let write = () => {};
    vi.spyOn(rows.latest().writes, "trash").mockImplementation((id) => new Promise<void>((done) => (write = () => void trash(id).then(done))));
    pickNow("Move to trash");
    go(TRASH_PATH);
    await act(async () => write());
    expect(await screen.findByRole("button", { name: "Restore Alpha" })).toBeTruthy();
    await settled();
    expect(visited).toEqual([]);
  });

  it("shows a count past 99 as 99+, and says all of it", async () => {
    setup({ before: (rows) => Array.from({ length: 100 }, (_, i) => addThread(rows, `t_${i}`)) });
    await titled("Alpha");
    await waitFor(() => expect(button().textContent).toBe("99+"));
    expect(button().getAttribute("aria-label")).toBe("Comments, 100 open");
  });

  it("starts a comment on the chosen text once they're shown", async () => {
    const { made } = setup();
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => {
      Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "First" }] }] })));
      made[0]!.set("open", true);
    });
    await settled();
    expect(beside().hidden).toBe(true);
    fireEvent.click(button());
    fireEvent.click(within(beside()).getByRole("button", { name: "Comment" }));
    expect(await within(beside()).findByLabelText(/^New comment/)).toBeTruthy();
  });

  it("shows an empty workspace's trash in the templates' place, and leaves a phone's page list closed there", async () => {
    narrow = true;
    setup({ path: TRASH_PATH, pages: [], account: role("owner") });
    expect(await screen.findByText("The trash is empty.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Start a page", hidden: true })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Pages", hidden: true }).classList.contains("open")).toBe(false);
  });
});
