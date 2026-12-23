// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offered, pick, pickNow } from "../ui/testing.ts";
import type { FakeRows } from "../rows/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { MOVE_SLOW_MS, Workspace } from "./Workspace.tsx";

/**
 * Moving pages in the workspace (M2 PR 11c): who gets the Move button, moves written on the device and queued, into and
 * out of Private with the pages under them, shares stopped on the way in, what closes Private, refusals with the
 * server's reason, and when the dialog closes.
 */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const as = (role: Account["workspaces"][number]["role"], more: Account["workspaces"] = []): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }, ...more] });
const PAGES = [page({ id: "p_a", title: "Alpha", sortKey: "a1" }), page({ id: "p_kid", title: "Kid", parentId: "p_a", sortKey: "a1" }), page({ id: "p_b", title: "Beta", sortKey: "a2" })];
function setup(account: Account = as("member"), path = "/p/p_a") {
  const { api, rows } = fakeWorld(PAGES, account);
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  return { api, rows, visited, go: (at: string) => rendered.rerender(view(at)) };
}
const opened = async (service: { made: unknown[]; latest: () => FakeRows }) => {
  await waitFor(() => expect(service.made).toHaveLength(1));
  await screen.findByLabelText("Page title");
  return service.latest();
};
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
const privateSection = () => within(sidebar()).getByRole("region", { name: "Private" });
/** The sidebar's pages as "parent > page", each section apart. */
const outline = (root: HTMLElement) =>
  within(root)
    .queryAllByRole("link")
    .filter((a) => a.getAttribute("href")?.startsWith("/p/") === true)
    .map((a) => {
      const parent = a.closest("ul")?.closest("li")?.querySelector("a");
      return parent === null || parent === undefined ? a.textContent : `${parent.textContent} > ${a.textContent}`;
    });
const workspaceOutline = () => outline(sidebar()).filter((l) => !outline(privateSection()).includes(l));
const moveDialog = () => screen.queryByRole("dialog", { name: /^Move / });
async function openMove() {
  await pick("Move");
  return within((await screen.findByRole("dialog", { name: /^Move / })) as HTMLElement);
}
const put = (rows: FakeRows, table: Parameters<FakeRows["put"]>[0], row: Parameters<FakeRows["put"]>[1]) => act(() => rows.put(table, row));

describe("positive", () => {
  it("moves a page inside another, written on the device for the queue, and keeps it open", async () => {
    const { rows, visited } = setup();
    const r = await opened(rows);
    const d = await openMove();
    fireEvent.change(d.getByLabelText("Move to"), { target: { value: "workspace:p_b" } });
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(workspaceOutline()).toEqual(["Beta", "Beta > Alpha", "Alpha > Kid"]));
    expect(moveDialog()).toBeNull();
    expect(r.queue).toEqual([{ op: "PATCH", id: "p_a" }]);
    expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Alpha");
    expect(visited).toEqual([]);
  });

  it("moves a page the reader made into Private with the page under it, and back out", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    let d = await openMove();
    fireEvent.change(d.getByLabelText("Move to"), { target: { value: "private:" } });
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(outline(privateSection())).toEqual(["Alpha", "Alpha > Kid"]));
    expect(workspaceOutline()).toEqual(["Beta"]);
    expect(await screen.findByText("Private: only you can see this page.")).toBeTruthy();
    // The Share button goes, since a Private page can't be shared.
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    d = await openMove();
    fireEvent.change(d.getByLabelText("Move to"), { target: { value: "workspace:" } });
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    // Last among the top-level pages, where a move puts a page.
    await waitFor(() => expect(workspaceOutline()).toEqual(["Beta", "Alpha", "Alpha > Kid"]));
    expect(outline(privateSection())).toEqual([]);
    expect(r.queue).toEqual([
      { op: "PATCH", id: "p_a" },
      { op: "PATCH", id: "p_a" },
    ]);
  });

  it("stops every share in a page on its way into Private, in the same step, after saying so", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    put(r, "page_share", { id: "u_g:p_a", page_id: "p_a", user_id: "u_g", level: "view" });
    put(r, "page_share", { id: "u_g:p_kid", page_id: "p_kid", user_id: "u_g", level: "edit" });
    put(r, "page_share", { id: "u_g:p_b", page_id: "p_b", user_id: "u_g", level: "edit" });
    const d = await openMove();
    fireEvent.change(d.getByLabelText("Move to"), { target: { value: "private:" } });
    expect(d.getByRole("note").textContent).toContain("shared with guests 2 times");
    fireEvent.click(d.getByRole("button", { name: "Stop sharing and move" }));
    await waitFor(() => expect(outline(privateSection())).toEqual(["Alpha", "Alpha > Kid"]));
    expect(r.queue).toEqual([
      { op: "DELETE", id: "u_g:p_a" },
      { op: "DELETE", id: "u_g:p_kid" },
      { op: "PATCH", id: "p_a" },
    ]);
  });
});

describe("negative", () => {
  it("gives a guest no Move button", async () => {
    const { rows } = setup(as("guest"));
    await opened(rows);
    expect(offered("Move")).toBe(false);
  });

  it("closes Private, saying why, for a page with one under it someone else made, and still moves it in the workspace", async () => {
    const { rows } = setup(as("owner"));
    const r = await opened(rows);
    put(r, "page", { id: "p_theirs", workspace_id: "w_1", parent_id: "p_kid", scope: "workspace", title: "Theirs", icon: null, sort_key: "a1", trashed_at: null, created_by: "u_9" });
    const d = await openMove();
    await waitFor(() => expect(d.getByText("It can't go into Private: only pages you made, with no pages others made inside them, can go there.")).toBeTruthy());
    expect((d.getByRole("option", { name: "Top of Private" }) as HTMLOptionElement).disabled).toBe(true);
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(workspaceOutline()[0]).toBe("Beta"));
    expect(r.queue).toEqual([{ op: "PATCH", id: "p_a" }]);
  });

  it("lists a move the server refused with the server's reason", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    const refused: Unsaved = {
      id: "o_1",
      table: "page",
      rowId: "p_a",
      op: "PATCH",
      data: { scope: "private" },
      status: "rejected:forbidden",
      reason: "only pages you made, with nothing under them made by others, move into your Private section",
      at: "2026-12-08T00:00:00Z",
    };
    await act(() => r.refuse([refused]));
    const item = within(await screen.findByRole("region", { name: "Couldn't save" })).getByRole("listitem").textContent;
    expect(item).toContain("Moving “Alpha” into Private");
    expect(item).toContain("Only pages you made, with nothing under them made by others, move into your Private section.");
  });

  it("shows an error when a move can't be written, and when the pages inside can't be read", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    const d = await openMove();
    r.failNextWrite();
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    expect((await screen.findByRole("alert")).textContent).toBe("the database is closed");
    expect(r.queue).toEqual([]);
    // The dialog stays open to try again.
    expect(moveDialog()).not.toBeNull();
    fireEvent.click(d.getByRole("button", { name: "Cancel" }));
    r.subtree = async () => Promise.reject(new Error("disk"));
    pickNow("Move");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Can't read the pages inside this one. Reload the page to try again."));
    expect(moveDialog()).toBeNull();
  });
});

describe("edge cases", () => {
  it("lets a page that has uploaded, but not come back with who made it, go into Private (decision 0134)", async () => {
    const { rows, go, visited } = setup();
    const r = await opened(rows);
    pickNow("New page");
    await waitFor(() => expect(visited).toHaveLength(1));
    go(visited[0]!);
    // The connection drops here: the change is off the queue, and the server's row hasn't arrived.
    act(() => r.deliver());
    await waitFor(async () => expect((await r.creating()).size).toBe(0));
    const d = await openMove();
    expect(d.queryByText(/can't go into Private/)).toBeNull();
    fireEvent.change(d.getByLabelText("Move to"), { target: { value: "private:" } });
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(outline(privateSection())).toEqual(["Untitled"]));
  });

  it("keeps Private closed to a page whose maker the server no longer knows", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    put(r, "page", { id: "p_a", workspace_id: "w_1", parent_id: null, scope: "workspace", title: "Alpha", icon: null, sort_key: "a1", trashed_at: null, created_by: null });
    const d = await openMove();
    expect((d.getByRole("option", { name: "Top of Private" }) as HTMLOptionElement).disabled).toBe(true);
  });

  it("says Move is waiting when the device's rows don't answer, only after a while, and opens it when they do", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    const read = r.subtree;
    let release = () => {};
    r.subtree = async (id) => {
      await new Promise<void>((done) => (release = done));
      return read(id);
    };
    vi.useFakeTimers();
    pickNow("Move");
    await act(() => vi.advanceTimersByTimeAsync(MOVE_SLOW_MS - 1));
    expect([screen.queryByRole("alert"), moveDialog()]).toEqual([null, null]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("alert").textContent).toBe("Move is still waiting for this device's copy of the workspace. If it doesn't open soon, reload the page.");
    release();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(moveDialog()).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(MOVE_SLOW_MS * 2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says nothing about waiting, then or later, when Move opens at once", async () => {
    const { rows } = setup();
    await opened(rows);
    vi.useFakeTimers();
    pickNow("Move");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(moveDialog()).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(MOVE_SLOW_MS * 2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("doesn't say Move is waiting once its read has failed, even after the error is cleared", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    r.subtree = async () => Promise.reject(new Error("disk"));
    vi.useFakeTimers();
    pickNow("Move");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("alert").textContent).toContain("Can't read the pages inside this one.");
    // Anything done next clears the error, and here it leaves the rows as they were.
    r.writes.create = () => new Promise(() => {});
    pickNow("New page");
    await act(() => vi.advanceTimersByTimeAsync(MOVE_SLOW_MS * 2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stops waiting for Move, saying nothing, once another page is opened", async () => {
    const { rows, go } = setup();
    const r = await opened(rows);
    r.subtree = () => new Promise(() => {});
    vi.useFakeTimers();
    pickNow("Move");
    await act(() => vi.advanceTimersByTimeAsync(MOVE_SLOW_MS));
    expect(screen.getByRole("alert").textContent).toContain("Move is still waiting");
    go("/p/p_b");
    await act(() => vi.advanceTimersByTimeAsync(MOVE_SLOW_MS * 2));
    expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Beta");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lets a page made on this device, which the server hasn't sent back, go into Private", async () => {
    const { rows, go, visited } = setup();
    const r = await opened(rows);
    pickNow("New page");
    await waitFor(() => expect(visited).toHaveLength(1));
    go(visited[0]!);
    const d = await openMove();
    expect(d.queryByText(/can't go into Private/)).toBeNull();
    fireEvent.change(d.getByLabelText("Move to"), { target: { value: "private:" } });
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(outline(privateSection())).toEqual(["Untitled"]));
    expect(r.queue.map((q) => q.op)).toEqual(["PUT", "PATCH"]);
  });

  it("closes on opening another page, on a switch, and when the Share dialog opens, and never shows both", async () => {
    const { rows, go } = setup(as("member", [{ id: "w_2", name: "Lab", role: "owner" }]));
    await opened(rows);
    await openMove();
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(moveDialog()).toBeNull();
    expect(screen.getByRole("dialog", { name: "Share “Alpha”" })).toBeTruthy();
    await openMove();
    expect(screen.queryByRole("dialog", { name: /^Share / })).toBeNull();
    go("/p/p_b");
    await screen.findByDisplayValue("Beta");
    expect(moveDialog()).toBeNull();
    go("/p/p_a");
    await screen.findByDisplayValue("Alpha");
    expect(moveDialog()).toBeNull();
    await openMove();
    pickNow("Lab");
    await waitFor(() => expect(moveDialog()).toBeNull());
  });

  it("closes Private when a page someone else made arrives under this one while the dialog is open", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    const d = await openMove();
    expect((d.getByRole("option", { name: "Top of Private" }) as HTMLOptionElement).disabled).toBe(false);
    put(r, "page", { id: "p_theirs", workspace_id: "w_1", parent_id: "p_kid", scope: "workspace", title: "Theirs", icon: null, sort_key: "a1", trashed_at: null, created_by: "u_9" });
    await waitFor(() => expect((d.getByRole("option", { name: "Top of Private" }) as HTMLOptionElement).disabled).toBe(true));
  });

  it("shows no page's subtree in another page's dialog when the first page's read ends late", async () => {
    const { rows, go } = setup();
    const r = await opened(rows);
    put(r, "page", { id: "p_theirs", workspace_id: "w_1", parent_id: "p_kid", scope: "workspace", title: "Theirs", icon: null, sort_key: "a1", trashed_at: null, created_by: "u_9" });
    const read = r.subtree;
    let release = () => {};
    r.subtree = async (id) => {
      const found = await read(id);
      if (id === "p_a") await new Promise<void>((done) => (release = done));
      return found;
    };
    pickNow("Move");
    go("/p/p_b");
    await screen.findByDisplayValue("Beta");
    const d = await openMove();
    expect((d.getByRole("option", { name: "Top of Private" }) as HTMLOptionElement).disabled).toBe(false);
    await act(async () => release());
    // Alpha's late answer, with a page others made in it, doesn't close Private for Beta.
    expect((d.getByRole("option", { name: "Top of Private" }) as HTMLOptionElement).disabled).toBe(false);
    expect(d.getAllByRole("option").map((o) => o.textContent!.trim())).toContain("Alpha");
  });

  it("follows pages changed elsewhere while open, and leaves out a page moved under this one", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    const d = await openMove();
    expect(d.getAllByRole("option").map((o) => o.textContent!.trim())).toContain("Beta");
    put(r, "page", { id: "p_b", workspace_id: "w_1", parent_id: "p_kid", scope: "workspace", title: "Beta", icon: null, sort_key: "a2", trashed_at: null, created_by: "u_1" });
    await waitFor(() => expect(d.getAllByRole("option").map((o) => o.textContent!.trim())).not.toContain("Beta"));
  });
});
