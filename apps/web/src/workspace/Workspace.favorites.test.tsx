// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storageSnapshots, type LocalServices } from "../offline/local.ts";
import type { FakeRows } from "../rows/testing.ts";
import { ApiError, type Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/** Favorites in the workspace (M1b PR 1): the star on a page, and the list at the top of the sidebar. */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const WITH: Account = { ...ACCOUNT, features: ["favorites"] };
const PAGES = () => [page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: "Beta", icon: "🐝" }), page({ id: "p_c", title: "" }), page({ id: "p_d", title: "Data", kind: "database" })];

function setup({ path = "/", account = WITH, local, offline = false }: { path?: string; account?: Account; local?: LocalServices; offline?: boolean } = {}) {
  const { api, rows } = fakeWorld(PAGES(), account);
  if (offline) api.account = () => Promise.reject(new ApiError(0, "can't reach the server"));
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} {...(local === undefined ? {} : { local })} />;
  const rendered = render(view(path));
  return { rows, visited, go: (at: string) => rendered.rerender(view(at)), unmount: rendered.unmount };
}
const opened = async (s: ReturnType<typeof setup>): Promise<FakeRows> => {
  await screen.findByRole("link", { name: "Alpha" });
  return s.rows.latest();
};
const star = (device: FakeRows, ...ids: string[]) => act(() => device.batch(() => ids.forEach((id, i) => device.put("favorite", { id: `u_1:${id}`, workspace_id: "w_1", page_id: id, sort_key: `a000${i}` }))));
const list = () => within(screen.getByRole("region", { name: "Favorites" }));
const names = () => list().getAllByRole("link").map((a) => a.textContent);
const starButton = () => screen.findByRole("button", { name: "Favorite" });
const press = (name: string) => fireEvent.click(list().getByRole("button", { name }));

describe("positive", () => {
  it("stars the open page and takes the star off, each change queued", async () => {
    const s = setup({ path: "/p/p_a" });
    const device = await opened(s);
    expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull();
    expect((await starButton()).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(await starButton());
    await waitFor(() => expect(names()).toEqual(["Alpha"]));
    expect((await starButton()).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(await starButton());
    await waitFor(() => expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull());
    expect(device.queue.map((q) => `${q.op} ${q.table} ${q.id}`)).toEqual(["PUT favorite u_1:p_a", "DELETE favorite u_1:p_a"]);
  });

  it("lists favorites in order, opens one, and marks the open one", async () => {
    const s = setup({ path: "/p/p_b" });
    star(await opened(s), "p_d", "p_b", "p_c");
    await waitFor(() => expect(names()).toEqual(["▦Data", "🐝Beta", "Untitled"]));
    expect(list().getAllByRole("link").map((a) => [a.getAttribute("href"), a.getAttribute("aria-current")])).toEqual([["/p/p_d", null], ["/p/p_b", "page"], ["/p/p_c", null]]);
    fireEvent.click(list().getByRole("link", { name: /Data/ }));
    expect(s.visited).toEqual(["/p/p_d"]);
  });

  it("moves favorites with the keyboard staying on them, and says where they went", async () => {
    const s = setup();
    star(await opened(s), "p_a", "p_b", "p_d");
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(list().queryByRole("button", { name: "Move Alpha down" })).toBeNull();
    press("Edit favorites");
    press("Move Alpha down");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "Alpha", "▦Data"]));
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Alpha down"));
    expect(list().getByRole("status").textContent).toBe("Alpha: 2 of 3");
    press("Move Alpha down");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "▦Data", "Alpha"]));
    // It's last now, so the button it was on can't be used: the keyboard goes to the other one.
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Alpha up"));
    press("Move Alpha up");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "Alpha", "▦Data"]));
    press("Remove Alpha from Favorites");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "▦Data"]));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Remove Data from Favorites");
    press("Edit favorites");
    expect(list().queryByRole("button", { name: /Remove/ })).toBeNull();
  });
});

describe("negative", () => {
  it("offers no star on a server that doesn't take one, and still lists what is there", async () => {
    const s = setup({ path: "/p/p_a", account: ACCOUNT });
    star(await opened(s), "p_a");
    await waitFor(() => expect(names()).toEqual(["Alpha"]));
    expect(screen.queryByRole("button", { name: "Favorite" })).toBeNull();
  });

  it("lists a star the server refused, with the reason", async () => {
    const s = setup({ path: "/p/p_a" });
    const device = await opened(s);
    const at = "2026-12-12T00:00:00Z";
    await act(() =>
      device.refuse([
        { id: "o1", table: "favorite", rowId: "u_1:p_a", op: "PUT", data: {}, status: "rejected:too_large", reason: null, at },
        { id: "o2", table: "favorite", rowId: "u_1:p_zzz", op: "DELETE", data: {}, status: "skipped:dependency", reason: null, at },
        { id: "o3", table: "favorite", rowId: "u_1:p_b", op: "PATCH", data: { sort_key: "a" }, status: "rejected:not_found", reason: null, at },
      ]),
    );
    const items = within(await screen.findByRole("region", { name: "Couldn't save" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual([
      "Adding “Alpha” to FavoritesA workspace has at most 100 favorites. Remove one to add another.Dismiss",
      "Removing a page from FavoritesAn earlier change to the same favorite wasn't saved.Dismiss",
      "Moving “Beta” in FavoritesThe page isn't in the workspace any more.Dismiss",
    ]);
  });

  it("says so when the device can't write", async () => {
    const s = setup({ path: "/p/p_a" });
    (await opened(s)).failNextWrite();
    fireEvent.click(await starButton());
    expect((await screen.findByRole("alert")).textContent).toContain("the database is closed");
  });
});

describe("edge cases", () => {
  it("offers the star offline when the server took one last time, and not when it didn't", async () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
    const local = { open: async () => null, purge: async () => [], ...storageSnapshots(storage) } as LocalServices;
    for (const [account, stars] of [[WITH, 1], [ACCOUNT, 0]] as const) {
      const online = setup({ account, local });
      await opened(online);
      online.unmount();
      const s = setup({ path: "/p/p_a", account, local, offline: true });
      await opened(s);
      await screen.findByRole("note");
      expect(screen.queryAllByRole("button", { name: "Favorite" })).toHaveLength(stars);
      s.unmount();
    }
  });

  it("drops a favorite from the list as its page goes to the trash, and brings it back", async () => {
    const s = setup();
    const device = await opened(s);
    star(device, "p_a", "p_b");
    await waitFor(() => expect(names()).toHaveLength(2));
    await act(() => device.writes.trash("p_a"));
    await waitFor(() => expect(names()).toEqual(["🐝Beta"]));
    await act(() => device.writes.restore("p_a"));
    await waitFor(() => expect(names()).toEqual(["Alpha", "🐝Beta"]));
  });
});
