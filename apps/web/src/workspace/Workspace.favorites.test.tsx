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
    await waitFor(() => expect(names()).toEqual(["Data", "🐝Beta", "Untitled"]));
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
    const ends = ["Move Alpha up", "Move Beta up", "Move Beta down", "Move Data down"].map((name) => (list().getByRole("button", { name }) as HTMLButtonElement).disabled);
    expect(ends).toEqual([true, false, false, true]);
    press("Move Alpha down");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "Alpha", "Data"]));
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Alpha down"));
    expect(list().getByRole("status").textContent).toBe("Alpha: 2 of 3");
    press("Move Alpha down");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "Data", "Alpha"]));
    // It's last now, so the button it was on can't be used: the keyboard goes to the other one.
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Alpha up"));
    press("Move Alpha up");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "Alpha", "Data"]));
    press("Remove Alpha from Favorites");
    await waitFor(() => expect(names()).toEqual(["🐝Beta", "Data"]));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Remove Data from Favorites");
    press("Done editing favorites");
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
      "Adding “Alpha” to FavoritesA workspace has at most 100 favorites, pages in the trash included. Remove one to add another.Dismiss",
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

describe("edge cases, the keyboard", () => {
  const three = async () => {
    const s = setup();
    const device = await opened(s);
    star(device, "p_a", "p_b", "p_d");
    await waitFor(() => expect(names()).toHaveLength(3));
    press("Edit favorites");
    return device;
  };
  const focused = () => document.activeElement?.getAttribute("aria-label");

  it("stays in a field the person has gone on to, when a change that failed is followed by another's", async () => {
    const device = await three();
    device.failNextWrite();
    press("Remove Beta from Favorites");
    await screen.findByRole("alert");
    const field = document.body.appendChild(document.createElement("input"));
    field.focus();
    act(() => device.remove("favorite", "u_1:p_b"));
    await waitFor(() => expect(names()).toHaveLength(2));
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it("isn't moved, and nothing is said, by the list being drawn again before the change", async () => {
    const device = await three();
    let release = () => {};
    const real = device.favoriteWrites.move;
    device.favoriteWrites.move = async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return real(...args);
    };
    press("Move Alpha down");
    act(() => device.put("page", { id: "p_new", workspace_id: "w_1", scope: "workspace", kind: "page", title: "New", sort_key: "z", trashed_at: null }));
    await screen.findByRole("link", { name: "New" });
    expect(list().getByRole("status").textContent).toBe("");
    release();
    await waitFor(() => expect(list().getByRole("status").textContent).toBe("Alpha: 2 of 3"));
    expect(focused()).toBe("Move Alpha down");
  });

  it("isn't taken by a change from another device long after a press", async () => {
    const device = await three();
    press("Move Alpha down");
    await waitFor(() => expect(focused()).toBe("Move Alpha down"));
    (document.activeElement as HTMLElement).blur();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    act(() => device.put("favorite", { id: "u_1:p_a", workspace_id: "w_1", page_id: "p_a", sort_key: "0" }));
    await waitFor(() => expect(names()[0]).toBe("Alpha"));
    expect(document.activeElement).toBe(document.body);
  });

  it("says the last one was removed, keeps the keyboard there, and starts afresh at the next star", async () => {
    const s = setup();
    const device = await opened(s);
    star(device, "p_a");
    await waitFor(() => expect(names()).toEqual(["Alpha"]));
    press("Edit favorites");
    press("Remove Alpha from Favorites");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull());
    expect(document.activeElement?.textContent).toBe("Alpha removed from Favorites");
    // What is said the moment the list is back, before anything else runs.
    const first = new Promise<string | null>((resolve) => {
      const watch = new MutationObserver(() => {
        const region = screen.queryByRole("region", { name: "Favorites" });
        if (region === null) return;
        watch.disconnect();
        resolve(within(region).getByRole("status").textContent);
      });
      watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    star(device, "p_b");
    expect(await first).toBe("");
    await waitFor(() => expect(names()).toEqual(["🐝Beta"]));
    expect(list().getByRole("button", { name: "Edit favorites" })).toBeTruthy();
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

  it("lists the other workspace's after switching, and never this one's there", async () => {
    const account: Account = { ...WITH, workspaces: [...WITH.workspaces, { id: "w_2", name: "Other", role: "member" }] };
    const s = setup({ account });
    const device = await opened(s);
    act(() =>
      device.batch(() => {
        device.put("page", { id: "p_x", workspace_id: "w_2", scope: "workspace", kind: "page", title: "Elsewhere", sort_key: "a", trashed_at: null });
        device.put("favorite", { id: "u_1:p_x", workspace_id: "w_2", page_id: "p_x", sort_key: "a" });
      }),
    );
    star(device, "p_a");
    await waitFor(() => expect(names()).toEqual(["Alpha"]));
    fireEvent.change(screen.getByLabelText("Workspace"), { target: { value: "w_2" } });
    expect(screen.queryByRole("region", { name: "Favorites" })).toBeNull();
    await waitFor(() => expect(names()).toEqual(["Elsewhere"]));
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

describe("the look (decision 0126)", () => {
  it("the star is outlined until the page is a favorite, then filled", async () => {
    await opened(setup({ path: "/p/p_a" }));
    const fill = async () => (await starButton()).querySelector('[data-icon-name="star"]')!.getAttribute("fill");
    expect(await fill()).toBe("none");
    fireEvent.click(await starButton());
    await waitFor(async () => expect(await fill()).toBe("currentColor"));
  });
});
