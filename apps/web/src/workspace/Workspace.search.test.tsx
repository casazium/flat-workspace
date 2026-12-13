// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RECENT, recentKey, storageSnapshots, type LocalServices } from "../offline/local.ts";
import type { FakeRows } from "../rows/testing.ts";
import { ApiError, type SearchAnswer } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * Search in the workspace (M1b PR 2): its button and keys, the titles it takes from the device, opening a result where
 * it matched, and the pages opened last, which go wherever the person's other data on the device goes.
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PAGES = () => [page({ id: "p_a", title: "Alpha plan" }), page({ id: "p_b", title: "Beta" }), page({ id: "p_d", title: "Vendors", kind: "database" }), page({ id: "p_t", title: "Old plan", trashedAt: "2026-12-01T00:00:00.000Z" })];

function memoryLocal() {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
    key: (i: number) => [...kept.keys()][i] ?? null,
    get length() {
      return kept.size;
    },
  };
  return { kept, local: { open: async () => null, purge: async () => [], ...storageSnapshots(storage) } as LocalServices };
}

function setup({ path = "/", local = memoryLocal().local, offline = false, answer }: { path?: string; local?: LocalServices; offline?: boolean; answer?: (q: string) => Promise<SearchAnswer> } = {}) {
  const { api, rows } = fakeWorld(PAGES(), ACCOUNT);
  if (offline) api.account = () => Promise.reject(new ApiError(0, "can't reach the server"));
  if (answer !== undefined) api.searching = answer;
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} local={local} />;
  const rendered = render(view(path));
  return { api, rows, visited, go: (at: string) => rendered.rerender(view(at)) };
}
const opened = async (s: ReturnType<typeof setup>): Promise<FakeRows> => {
  await screen.findByRole("link", { name: "Alpha plan" });
  return s.rows.latest();
};
const searchButton = () => screen.getByRole("button", { name: /^Search/ });
const box = () => screen.findByRole("combobox", { name: "Search pages" });
const type = async (text: string) => fireEvent.change(await box(), { target: { value: text } });
const titles = () => within(screen.getByRole("group", { name: "Titles" })).getAllByRole("option").map((o) => o.textContent);
const row = (device: FakeRows, id: string, title: string, parent: string) =>
  act(() => device.put("page", { id, workspace_id: "w_1", parent_id: parent, title, sort_key: "a", kind: "row", scope: "workspace", trashed_at: null }));

describe("positive", () => {
  it("opens from its button and from Ctrl+K or Cmd+K anywhere, and gives the keyboard back when it closes", async () => {
    const s = setup();
    await opened(s);
    searchButton().focus();
    fireEvent.click(searchButton());
    fireEvent.keyDown(await box(), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(document.activeElement).toBe(searchButton());
    for (const keys of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(fireEvent.keyDown(document.body, { key: "k", ...keys })).toBe(false);
      expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
      fireEvent.keyDown(await box(), { key: "Escape" });
    }
  });

  it("searches the titles of the sidebar's pages and of the rows of its databases, not the trash's", async () => {
    const s = setup();
    const device = await opened(s);
    row(device, "r_1", "Acme plan", "p_d");
    row(device, "r_gone", "Orphan plan", "p_missing");
    fireEvent.click(searchButton());
    await type("plan");
    await waitFor(() => expect(titles()).toEqual(["Acme plan in Vendors", "Alpha plan"]));
  });

  it("opens a page the server found at the block where it matched", async () => {
    const s = setup({ answer: async () => ({ results: [{ pageId: "p_b", title: "Beta", kind: "page", blockId: "blk 1", snippet: [{ text: "plan", mark: true }] }], preparing: false }) });
    await opened(s);
    fireEvent.click(searchButton());
    await type("plan");
    const found = await screen.findByRole("group", { name: "In pages" });
    fireEvent.click(within(found).getByRole("option"));
    expect(s.visited.at(-1)).toBe("/p/p_b#block=blk%201");
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(s.api.calls).toContain("search plan");
  });

  it("lists the pages opened last, newest first, before anything is typed", async () => {
    const s = setup({ path: "/p/p_b" });
    await opened(s);
    s.go("/p/p_a");
    s.go("/p/nope");
    await waitFor(() => fireEvent.click(searchButton()));
    const recent = within(await screen.findByRole("group", { name: "Recent" }));
    expect(recent.getAllByRole("option").map((o) => o.textContent)).toEqual(["Alpha plan", "Beta"]);
  });
});

describe("negative", () => {
  it("doesn't open for other keys with K", async () => {
    await opened(setup());
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, altKey: true });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("searches only titles when the workspace opened offline", async () => {
    const { local } = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const s = setup({ offline: true, local });
    await opened(s);
    fireEvent.click(searchButton());
    await type("plan");
    await new Promise((done) => setTimeout(done, 300));
    expect(s.api.calls.some((c) => c.startsWith("search"))).toBe(false);
    expect(screen.getAllByRole("status").some((el) => el.textContent === "Only titles are searched while you're offline.")).toBe(true);
  });

  it("deletes the person's recent pages when they sign out", async () => {
    const { kept, local } = memoryLocal();
    const s = setup({ path: "/p/p_a", local });
    await opened(s);
    await waitFor(() => expect(kept.get(recentKey("u_1", "w_1"))).toBe('["p_a"]'));
    fireEvent.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await waitFor(() => expect(kept.has(recentKey("u_1", "w_1"))).toBe(false));
  });
});

describe("edge cases", () => {
  it("keeps the person's recent pages when the device opens for them, and deletes everyone else's", async () => {
    const { kept, local } = memoryLocal();
    kept.set(recentKey("u_other", "w_1"), '["p_a"]');
    kept.set(recentKey("u_1", "w_1"), '["p_b"]');
    await opened(setup({ local }));
    await waitFor(() => expect([...kept.keys()].filter((k) => k.includes("recent"))).toEqual([recentKey("u_1", "w_1")]));
  });

  it("keeps at most MAX_RECENT recent pages, each once, ignoring what can't be read", () => {
    const { kept, local } = memoryLocal();
    for (let i = 0; i < MAX_RECENT + 5; i++) local.rememberRecent!("u_1", "w_1", `p${i % (MAX_RECENT + 2)}`);
    const list = local.recent!("u_1", "w_1");
    expect(list).toHaveLength(MAX_RECENT);
    expect(JSON.parse(kept.get(recentKey("u_1", "w_1"))!)).toEqual(list);
    expect(new Set(list).size).toBe(MAX_RECENT);
    expect(list[0]).toBe(`p${(MAX_RECENT + 4) % (MAX_RECENT + 2)}`);
    kept.set(recentKey("u_1", "w_1"), "not json");
    expect(local.recent!("u_1", "w_1")).toEqual([]);
    kept.set(recentKey("u_1", "w_1"), '["a", 5, null, "b"]');
    expect(local.recent!("u_1", "w_1")).toEqual(["a", "b"]);
    kept.set(recentKey("u_1", "w_1"), '{"a": 1}');
    expect(local.recent!("u_1", "w_1")).toEqual([]);
  });

  it("opens from Ctrl+K on a keyboard layout whose K key types another letter", async () => {
    await opened(setup());
    expect(fireEvent.keyDown(document.body, { key: "л", code: "KeyK", ctrlKey: true })).toBe(false);
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
  });

  it("opens once however often it is asked", async () => {
    const s = setup();
    await opened(s);
    fireEvent.click(searchButton());
    await box();
    fireEvent.click(searchButton());
    expect(screen.getAllByRole("dialog", { name: "Search" })).toHaveLength(1);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(screen.getAllByRole("dialog", { name: "Search" })).toHaveLength(1);
  });
});
