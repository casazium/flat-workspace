// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { menuOf, offeredBeside, pathLink, pickNow, settingsListed } from "../ui/testing.ts";
import type { Account, Page, Role } from "./api.ts";
import { EXPORT_PATH, MEMBERS_PATH, PLAN_PATH, SETTINGS_PATH } from "./settings.ts";
import { fakeConnector, fakeWorld, page, typeInto } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/** What's around a page: the sidebar and its menus, Settings, the line over the title (decision 0128). */

let narrow = false;
beforeEach(() => {
  narrow = false;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) => ({ media: query, matches: query === "(max-width: 720px)" && narrow, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PAGES = () => [
  page({ id: "p_a", title: "Alpha", sortKey: "a1" }),
  page({ id: "p_b", title: "Beta", sortKey: "a2", parentId: "p_a" }),
  page({ id: "p_c", title: "", sortKey: "a3", parentId: "p_b" }),
  page({ id: "p_d", title: "Delta", sortKey: "a4", parentId: "p_c" }),
];
const as = (role: Role, more: Account["workspaces"] = []): Account => ({ user: { id: "u_1", email: "ada@example.test", name: "Ada" }, workspaces: [{ id: "w_1", name: "Studio", role }, ...more] }) as Account;
function setup({ path = "/", role = "owner", pages = PAGES(), more = [] }: { path?: string; role?: Role; pages?: Page[]; more?: Account["workspaces"] } = {}) {
  const { api, rows } = fakeWorld(pages, as(role, more));
  const { connect, made } = fakeConnector();
  const visited: string[] = [];
  let rendered: ReturnType<typeof render>;
  const view = (at: string) => (
    <Workspace
      api={api}
      connect={connect}
      rows={rows}
      path={at}
      navigate={(p) => {
        visited.push(p);
        rendered.rerender(view(p));
      }}
    />
  );
  rendered = render(view(path));
  return { api, rows, made, visited, go: (at: string) => rendered.rerender(view(at)) };
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages", hidden: true });
const loaded = () => screen.findByRole("link", { name: "Alpha", hidden: true });
const title = async (name: string) => await waitFor(() => expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe(name));
const states = () => [...document.querySelectorAll(".save-state")];

describe("positive", () => {
  it("has the workspace's menu on its name: Settings and Invite people for an owner, and Sign out", async () => {
    const { visited } = setup({ path: "/p/p_a" });
    await loaded();
    expect(offeredBeside("Settings")).toEqual(["Settings", "Invite people", "Sign out"]);
    pickNow("Invite people");
    expect(visited).toEqual([MEMBERS_PATH]);
    pickNow("Settings");
    expect(visited.at(-1)).toBe(SETTINGS_PATH);
    expect(screen.getByRole("heading", { level: 1, name: "General" })).toBeTruthy();
  });

  it("opens Settings from the end of the sidebar, marked there on any of its screens", async () => {
    const { go, visited } = setup({ path: "/p/p_a" });
    await loaded();
    const link = within(sidebar()).getByRole("link", { name: "Settings" });
    expect(link.getAttribute("aria-current")).toBeNull();
    fireEvent.click(link);
    expect(visited).toEqual([SETTINGS_PATH]);
    go(EXPORT_PATH);
    expect(within(sidebar()).getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    go("/inbox");
    expect(within(sidebar()).getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBeNull();
    expect(settingsListed()).toBeNull();
  });

  it("says over the title how the page is saved, once, in the editor's place", async () => {
    const { made } = setup({ path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    const line = states()[0]!;
    expect(line.closest("header")).not.toBeNull();
    act(() => made[0]!.set("open", true));
    await waitFor(() => expect(line.textContent).toBe("Saved"));
    expect(line.getAttribute("role")).toBe("status");
    expect(line.getAttribute("data-state")).toBe("saved");
    act(() => made[0]!.set("open", false));
    await waitFor(() => expect(line.textContent).toBe("Saving…"));
    expect(line.className).toBe("save-state");
    expect(states()).toEqual([line]);
  });

  it("gives a state that has to be read the page's width, in the same live region", async () => {
    const { made } = setup({ path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    const line = states()[0]!;
    act(() => made[0]!.set("open", true));
    await waitFor(() => expect(line.textContent).toBe("Saved"));
    act(() => made[0]!.set("blocked", false));
    await waitFor(() => expect(line.className).toBe("save-state problem long"));
    expect(line.textContent!.length).toBeGreaterThan(20);
    expect(states()).toEqual([line]);
  });

  it("says where a page is, and goes up to the pages it's in", async () => {
    const { visited } = setup({ path: "/p/p_d" });
    await title("Delta");
    const path = screen.getByRole("navigation", { name: "Where this page is" });
    expect(path.textContent).toBe("PagesAlphaBetaUntitled");
    fireEvent.click(await pathLink("Beta"));
    expect(visited).toEqual(["/p/p_b"]);
    await title("Beta");
    expect(screen.getByRole("navigation", { name: "Where this page is" }).textContent).toBe("PagesAlpha");
  });

  it("says a Private page is in Private, not among the workspace's pages", async () => {
    const { rows, go } = setup({ path: "/p/p_a" });
    await title("Alpha");
    act(() => rows.latest().put("page", { id: "p_mine", workspace_id: "w_1", parent_id: null, scope: "private", title: "Mine", icon: null, sort_key: "a5", trashed_at: null, created_by: "u_1" }));
    go("/p/p_mine");
    await title("Mine");
    expect(screen.getByRole("navigation", { name: "Where this page is" }).textContent).toBe("Private");
  });
});

describe("negative", () => {
  it("offers a member no Invite people, and a guest nothing new, under what's shared with them", async () => {
    setup({ path: "/p/p_a", role: "member" });
    await loaded();
    expect(offeredBeside("Settings")).toEqual(["Settings", "Sign out"]);
    expect(offeredBeside("New page")).toEqual(["New page", "New database", "From a template"]);
    cleanup();
    setup({ path: "/p/p_a", role: "guest" });
    await loaded();
    expect(menuOf("New page")).toBeNull();
    expect(menuOf("New private page")).toBeNull();
    expect(within(sidebar()).queryByRole("heading", { name: "Pages" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Where this page is" }).textContent).toBe("Shared with you");
  });

  it("asks about unsent changes in a dialog, and Escape stays signed in and gives the keyboard back", async () => {
    const { api, made } = setup({ path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.set("open", true));
    pickNow("New page");
    await waitFor(() => expect(offeredBeside("Settings")).toContain("Sign out"));
    pickNow("Sign out");
    const ask = await screen.findByRole("alertdialog", { name: "Sign out with unsaved changes" });
    expect(ask.contains(document.activeElement)).toBe(true);
    expect(ask.closest("nav")).toBeNull();
    fireEvent.keyDown(ask, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(menuOf("Settings"));
    expect(api.calls).not.toContain("signOut");
  });

  it("puts the page out of reach on a phone while it asks about unsent changes, and back after", async () => {
    narrow = true;
    const { made, visited } = setup({ path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.set("open", true));
    const openList = () => fireEvent.click(screen.getByRole("button", { name: /^Pages/ }));
    openList();
    pickNow("New page");
    await waitFor(() => expect(visited).toHaveLength(1));
    openList();
    pickNow("Sign out");
    const ask = await screen.findByRole("alertdialog", { name: "Sign out with unsaved changes" });
    const header = () => document.querySelector(".page-view > header")!.hasAttribute("inert");
    expect(header()).toBe(true);
    expect(ask.closest("[inert]")).toBeNull();
    fireEvent.keyDown(ask, { key: "Escape" });
    expect(header()).toBe(false);
  });

  it("shows no template picker over Settings in a workspace without pages", async () => {
    const { go } = setup({ path: SETTINGS_PATH, pages: [] });
    await screen.findByRole("heading", { level: 1, name: "General" });
    await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(screen.queryByRole("region", { name: "Start a page" })).toBeNull();
    go("/");
    expect(await screen.findByRole("region", { name: "Start a page" })).toBeTruthy();
  });

  it("says nothing of saving over a database, which has no text of its own", async () => {
    setup({ path: "/p/p_db", pages: [...PAGES(), page({ id: "p_db", title: "Tasks", kind: "database", sortKey: "a9" })] });
    await title("Tasks");
    expect(states()).toEqual([]);
  });
});

describe("edge cases", () => {
  it("on a phone, no screen of Settings opens under the page list, Billing's return from paying included", async () => {
    narrow = true;
    for (const path of [SETTINGS_PATH, MEMBERS_PATH, PLAN_PATH, EXPORT_PATH]) {
      setup({ path });
      await loaded();
      await act(async () => await new Promise((r) => setTimeout(r, 0)));
      expect(sidebar().className, path).toBe("sidebar drawer");
      cleanup();
    }
  });

  it("starts a page's path at the first page the reader can see, and doesn't go round a loop", async () => {
    const { go } = setup({ path: "/p/p_x", pages: [page({ id: "p_a", title: "Alpha" }), page({ id: "p_x", title: "Ex", parentId: "p_hidden" }), page({ id: "p_1", title: "One", parentId: "p_2" }), page({ id: "p_2", title: "Two", parentId: "p_1" })] });
    await title("Ex");
    expect(within(screen.getByRole("navigation", { name: "Where this page is" })).queryAllByRole("link")).toEqual([]);
    go("/p/p_1");
    await title("One");
    // One is in Two, which is in One: each is named once.
    expect(within(screen.getByRole("navigation", { name: "Where this page is" })).getAllByRole("link").map((a) => a.textContent)).toEqual(["One", "Two"]);
  });

  it("starts each page's saved state afresh, never with the last page's", async () => {
    const { made, go } = setup({ path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.set("open", true));
    await waitFor(() => expect(states()[0]!.textContent).toBe("Saved"));
    go("/p/p_b");
    await title("Beta");
    expect(states().map((s) => s.getAttribute("data-state"))).toEqual(["connecting"]);
  });

  it("lists two workspaces of one name apart, the one in use marked, and does nothing when it's chosen", async () => {
    const { visited, api } = setup({ path: "/p/p_a", more: [{ id: "w_2", name: "Studio", role: "member" }] });
    await loaded();
    fireEvent.click(menuOf("Settings")!);
    const both = within(screen.getByRole("group", { name: "Workspaces" })).getAllByRole("menuitemradio", { name: "Studio" });
    expect(both.map((b) => b.getAttribute("aria-checked")).sort()).toEqual(["false", "true"]);
    fireEvent.click(both.find((b) => b.getAttribute("aria-checked") === "true")!);
    expect(visited).toEqual([]);
    fireEvent.click(menuOf("Settings")!);
    fireEvent.click(screen.getAllByRole("menuitemradio").find((b) => b.getAttribute("aria-checked") === "false")!);
    await waitFor(() => expect(api.workspace()).toBe("w_2"));
  });

  it("opens search over an open menu, which goes", async () => {
    setup({ path: "/p/p_a" });
    await title("Alpha");
    fireEvent.click(menuOf("History")!);
    fireEvent.keyDown(document.activeElement!, { key: "k", ctrlKey: true });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(await screen.findByRole("combobox")).toBe(document.activeElement);
  });

  it("keeps the words typed while the state over them changes", async () => {
    const { made } = setup({ path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    act(() => made[0]!.set("open", true));
    act(() => typeInto(made[0]!.doc, "Kept words"));
    for (const status of ["connecting", "open", "blocked", "open"] as const) act(() => made[0]!.set(status, status === "open"));
    await waitFor(() => expect(screen.getByText("Kept words")).toBeTruthy());
  });
});
