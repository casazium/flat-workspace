// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localName } from "../offline/local.ts";
import { memoryLocal } from "../offline/testing.ts";
import type { Account, Page, PageLook } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page, typeInto } from "./testing.ts";
import { reconcile, SCHEMA, TRASH_PATH, Workspace } from "./Workspace.tsx";

/** Deleting for good in the whole app (decision 0164): who may, what goes from the screen, and words that go with a page. */
afterEach(cleanup);

const AT = "2026-12-01T00:00:00.000Z";
const NONE = { pages: 0, tables: 0, rows: 0, files: 0, breaks: [], moreBreaks: 0 };
const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
const PAGES = () => [page({ id: "p_a", title: "Alpha" }), page({ id: "p_old", title: "Old", trashedAt: AT }), page({ id: "p_in", title: "Inner", parentId: "p_old", trashedAt: AT }), page({ id: "p_z", title: "Last", trashedAt: "2026-11-01T00:00:00.000Z" })];
function setup({ role = "owner" as Account["workspaces"][number]["role"], path = TRASH_PATH, pages = PAGES(), local = memoryLocal() }: { role?: Account["workspaces"][number]["role"]; path?: string; pages?: Page[]; local?: ReturnType<typeof memoryLocal> } = {}) {
  const { api, rows } = fakeWorld(pages, as(role));
  const look = vi.fn(async (): Promise<PageLook> => ({ ...NONE, pages: 1, mark: "m" }));
  const remove = vi.fn(async () => ({ deleted: 2 }));
  Object.assign(api, { lookAtTrashed: look, deleteForGood: remove });
  const { connect, made } = fakeConnector();
  const view = (at: string) => <Workspace api={api} connect={connect} rows={rows} path={at} navigate={() => {}} local={local} />;
  const rendered = render(view(path));
  return { rows, look, remove, local, made, go: (at: string) => rendered.rerender(view(at)) };
}
const copy = (id: string, user = "u_1") => localName(user, SCHEMA, id);
const hold = (local: ReturnType<typeof memoryLocal>, id: string, unsent: boolean, user = "u_1") => {
  local.stored.set(copy(id, user), new Uint8Array());
  if (unsent) local.markUnsent(copy(id, user), true);
};
const mine = (id: string, title: string) => ({ id, workspace_id: "w_1", scope: "private", title, icon: null, parent_id: null, sort_key: "a", trashed_at: AT, created_by: "u_1" });
const lost = () => screen.queryByRole("region", { name: "Couldn't save" });

describe("positive", () => {
  it("deletes a page for good: its line goes at once, before the device's rows do, and it isn't sent from the queue", async () => {
    const { rows, look, remove } = setup();
    const del = await screen.findByRole("button", { name: "Delete for good Old" });
    await act(async () => void fireEvent.click(del));
    const ask = screen.getByRole("alertdialog", { name: "Delete “Old” for good?" });
    await act(async () => void fireEvent.click(within(ask).getByRole("button", { name: "Delete for good" })));
    expect([look.mock.calls, remove.mock.calls]).toEqual([[["p_old"]], [["p_old", "m"]]]);
    expect(await screen.findByText("“Old” was deleted for good.")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Pages in the trash" })).getAllByRole("listitem").map((li) => li.querySelector("strong")!.textContent)).toEqual(["Last"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Restore Last" }));
    expect(rows.latest().queue).toEqual([]);
    // The rows go too, in time; nothing comes back.
    act(() => rows.latest().batch(() => (rows.latest().remove("page", "p_old"), rows.latest().remove("page", "p_in"))));
    await waitFor(() => expect(screen.queryByText("Old")).toBeNull());
  });

  it("waits for a page moved out of it on this device to be sent before it counts", async () => {
    const { rows, look } = setup({ pages: [...PAGES(), page({ id: "p_live", title: "Live" })] });
    await screen.findByRole("button", { name: "Delete for good Old" });
    await act(async () => void (await rows.latest().writes.rename("p_live", "Moved")));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Delete for good Old" })));
    expect(screen.getByText("Saving this device's changes first…")).toBeTruthy();
    expect(look).not.toHaveBeenCalled();
    await act(async () => rows.latest().deliver());
    await waitFor(() => expect(look).toHaveBeenCalledTimes(1));
  });

  it("says when words written offline went with a page, by its name, until that's dismissed", async () => {
    const local = memoryLocal();
    hold(local, "p_a", true);
    hold(local, "p_z", false);
    const { rows } = setup({ role: "member", path: "/", local });
    await screen.findByRole("link", { name: "Alpha" });
    act(() => rows.latest().batch(() => (rows.latest().remove("page", "p_a"), rows.latest().remove("page", "p_z"))));
    act(() => rows.latest().finishSync());
    await waitFor(() => expect(lost()).not.toBeNull());
    expect(within(lost()!).getAllByRole("listitem")).toHaveLength(1);
    expect(lost()!.textContent).toContain("What you'd written offline in “Alpha”The page went to the trash or was deleted, or you can no longer open it.");
    await waitFor(() => expect([...local.stored.keys()]).toEqual([]));
    expect(local.unsentCopies().size).toBe(0);
    act(() => rows.latest().finishSync());
    fireEvent.click(within(lost()!).getByRole("button", { name: "Dismiss: What you'd written offline in “Alpha”" }));
    await waitFor(() => expect(lost()).toBeNull());
  });

  it("offers an admin the workspace's pages to delete, as it does an owner", async () => {
    setup({ role: "admin" });
    expect(await screen.findByRole("button", { name: "Delete for good Old" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Empty trash…" })).toBeTruthy();
  });
});

describe("negative", () => {
  it.each(["member", "guest"] as const)("offers a %s only their own Private pages to delete", async (role) => {
    const { rows } = setup({ role, pages: role === "guest" ? [] : PAGES() });
    await screen.findByRole("heading", { name: "Trash" });
    act(() => rows.latest().put("page", mine("p_mine", "Diary")));
    expect(await screen.findByRole("button", { name: "Delete for good Diary" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^(Delete for good|Empty)/ })).toHaveLength(2);
  });

  it("says nothing of a page that's gone with every word saved, or of another person's words", async () => {
    const local = memoryLocal();
    hold(local, "p_a", false);
    hold(local, "p_a", true, "u_2");
    const { rows } = setup({ path: "/", local });
    await screen.findByRole("link", { name: "Alpha" });
    act(() => rows.latest().remove("page", "p_a"));
    act(() => rows.latest().finishSync());
    await waitFor(() => expect([...local.stored.keys()]).toEqual([copy("p_a", "u_2")]));
    expect(await rows.latest().unsaved()).toEqual([]);
    expect(lost()).toBeNull();
  });

  it("tells whoever opens its address that it may be deleted for good", async () => {
    setup({ path: "/p/p_never" });
    expect(await screen.findByText("This page isn't in the workspace. It may be in the trash, or deleted for good.")).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("names words lost in a page that was already in the trash, and says “a page” when its name was never here", async () => {
    const local = memoryLocal();
    hold(local, "p_old", true);
    hold(local, "p_unknown", true);
    const { rows } = setup({ path: "/", local });
    await screen.findByRole("link", { name: "Alpha" });
    act(() => rows.latest().batch(() => (rows.latest().remove("page", "p_old"), rows.latest().remove("page", "p_in"))));
    act(() => rows.latest().finishSync());
    await waitFor(() => expect(lost()?.textContent).toContain("“Old”"));
    expect(lost()!.textContent).toContain("What you'd written offline in a page");
  });

  it.each(["the page service closes it first", "its row goes first"])("names a page open here, whose words were typed since it opened, when %s", async (order) => {
    const { rows, made, local } = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    await waitFor(() => expect(made.length).toBeGreaterThan(0));
    act(() => made[0]!.set("connecting"));
    act(() => {
      made[0]!.saved = false;
      typeInto(made[0]!.doc, "offline words");
    });
    expect(local.unsentCopies().size).toBe(1);
    if (order === "its row goes first") {
      act(() => rows.latest().remove("page", "p_a"));
      act(() => rows.latest().finishSync());
    } else act(() => made[0]!.set("revoked"));
    await waitFor(() => expect(lost()?.textContent).toContain("What you'd written offline in “Alpha”"));
    expect(within(lost()!).getAllByRole("listitem")).toHaveLength(1);
    await waitFor(() => expect(local.unsentCopies().size).toBe(0));
  });

  it("tells once of words whose copy isn't there, and not again after each sync", async () => {
    const local = memoryLocal();
    local.markUnsent(copy("p_gone"), true);
    const { rows } = setup({ path: "/", local });
    await waitFor(() => expect(lost()).not.toBeNull());
    fireEvent.click(within(lost()!).getByRole("button", { name: /^Dismiss/ }));
    await waitFor(() => expect(lost()).toBeNull());
    act(() => rows.latest().finishSync());
    await act(async () => void (await reconcile(rows.latest(), local, "u_1")));
    expect(await rows.latest().unsaved()).toEqual([]);
  });

  it("keeps the words' copy when it can't record that they're going", async () => {
    const local = memoryLocal();
    hold(local, "p_gone", true);
    const { rows } = setup({ path: "/" });
    await screen.findByRole("link", { name: "Alpha" });
    const device = rows.latest();
    await expect(reconcile({ ...device, recordLost: () => Promise.reject(new Error("full")) }, local, "u_1")).rejects.toThrow("full");
    expect(local.stored.has(copy("p_gone"))).toBe(true);
    expect(await reconcile(device, local, "u_1")).toEqual([copy("p_gone")]);
    expect((await device.unsaved()).map((u) => u.id)).toEqual(["lost:p_gone"]);
  });

  it("takes away the offer to undo a trashing once something is deleted for good", async () => {
    const { go, rows, remove } = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(screen.getByRole("button", { name: "Page actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
    go(TRASH_PATH);
    const del = await screen.findByRole("button", { name: "Delete for good Alpha" });
    await act(async () => void fireEvent.click(del));
    // Its trashing is still to be sent, and goes first.
    expect(screen.getByText("Saving this device's changes first…")).toBeTruthy();
    await act(async () => rows.latest().deliver());
    const sure = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete for good" }) as HTMLButtonElement;
    await waitFor(() => expect(sure.disabled).toBe(false));
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    await act(async () => void fireEvent.click(sure));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});
