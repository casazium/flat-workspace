// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryLocal } from "../offline/testing.ts";
import type { Page } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/** What opening, making and trashing a page leaves on the screen, and where the keyboard goes (decision 0124). */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const A = page({ id: "p_a", title: "Alpha", sortKey: "a1" });
const KID = page({ id: "p_kid", title: "Kid", parentId: "p_a", sortKey: "a1" });
const B = page({ id: "p_b", title: "Beta", sortKey: "a2" });
const phone = () => vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));

/** The workspace with an address that moves, as in the app. */
function setup(pages: Page[] = [A, KID, B], { path = "/", recent = [] as string[], synced = true, kept = true } = {}) {
  const { api, rows } = fakeWorld(pages, ACCOUNT, { synced });
  const { connect, made } = fakeConnector();
  const local = memoryLocal();
  for (const id of [...recent].reverse()) local.rememberRecent?.("u_1", "w_1", id);
  const visited: string[] = [];
  let go: (path: string) => void = () => {};
  function World() {
    const [at, setAt] = useState(path);
    go = setAt;
    return (
      <Workspace
        api={api}
        connect={connect}
        rows={rows}
        path={at}
        navigate={(to, options) => {
          visited.push(options?.replace === true ? `replace ${to}` : to);
          setAt(to);
        }}
        {...(kept ? { local } : {})}
      />
    );
  }
  render(<World />);
  return { rows, visited, made, go: (to: string) => act(() => go(to)) };
}
const title = () => screen.queryByLabelText("Page title") as HTMLInputElement | null;
const opened = (name: string) => waitFor(() => expect(title()?.value).toBe(name));
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const notice = () => screen.queryByText(/^Moved “/);

describe("positive", () => {
  it("opens the page opened last here, in the place of the bare address", async () => {
    const { visited } = setup(undefined, { recent: ["p_b", "p_a"] });
    await opened("Beta");
    expect(visited).toEqual(["replace /p/p_b"]);
    expect(document.activeElement).not.toBe(title());
  });

  it("opens the first page on a device that has opened none", async () => {
    setup();
    await opened("Alpha");
  });

  it("gives a new page's title the keyboard, and a new database's", async () => {
    setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    const button = screen.getByRole("button", { name: "+ New page" });
    button.focus();
    fireEvent.click(button);
    await opened("");
    expect(document.activeElement).toBe(title());
    await press("+ New database");
    await waitFor(() => expect(document.activeElement).toBe(title()));
  });

  it("offers a page just trashed back, opens another meanwhile, and Undo restores it and opens it", async () => {
    const { rows } = setup(undefined, { path: "/p/p_b", recent: ["p_b", "p_kid"] });
    await opened("Beta");
    await press("Move to trash");
    expect((await screen.findByText(/^Moved “/)).textContent).toBe("Moved “Beta” to the trash.");
    await opened("Kid");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await opened("Beta");
    expect(notice()).toBeNull();
    expect(rows.latest().queue.map((q) => q.op)).toEqual(["PATCH", "PATCH"]);
    expect(within(screen.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: "Beta" })).toBeTruthy();
  });
});

describe("negative", () => {
  it("doesn't open the page just trashed, or one inside it, though it was opened last", async () => {
    const { visited } = setup(undefined, { path: "/p/p_kid", recent: ["p_kid", "p_a"] });
    await opened("Kid");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: "Alpha" }));
    await opened("Alpha");
    await press("Move to trash");
    await opened("Beta");
    expect(visited).toEqual(["/p/p_a", "/", "replace /p/p_b"]);
  });

  it("says the trash failed, and offers nothing back", async () => {
    const { rows } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    rows.latest().writes.trash = () => Promise.reject(new Error("The device is full."));
    await press("Move to trash");
    expect((await screen.findByRole("alert")).textContent).toContain("The device is full.");
    expect(notice()).toBeNull();
    expect(title()?.value).toBe("Alpha");
  });

  it("opens no page by itself on a phone, which starts on the page list, or where nothing is kept on the device", async () => {
    phone();
    const one = setup();
    await screen.findByRole("link", { name: "Alpha" });
    expect(one.visited).toEqual([]);
    cleanup();
    vi.unstubAllGlobals();
    const other = setup(undefined, { kept: false });
    expect(await screen.findByText("Pick a page, or create a new one.")).toBeTruthy();
    expect(other.visited).toEqual([]);
  });
});

describe("edge cases", () => {
  it("leaves an empty workspace on its templates, and stays there when a first page arrives", async () => {
    const { rows, visited } = setup([]);
    expect(await screen.findByRole("heading", { name: "Start a page" })).toBeTruthy();
    act(() => rows.latest().put("page", { id: "p_n", workspace_id: "w_1", parent_id: null, scope: "workspace", title: "New", icon: null, sort_key: "a5", trashed_at: null, created_by: "u_2" }));
    await screen.findByRole("link", { name: "New" });
    expect(visited).toEqual([]);
  });

  it("gives the title the keyboard once: opened again, the page leaves it alone", async () => {
    const { visited, go } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    await press("+ New page");
    await waitFor(() => expect(document.activeElement).toBe(title()));
    const made = visited.at(-1)!;
    go("/p/p_a");
    await opened("Alpha");
    go(made);
    await opened("");
    expect(document.activeElement).not.toBe(title());
  });

  it("keeps the new title's keyboard on a phone, though the page list was open over the page", async () => {
    phone();
    setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    fireEvent.click(screen.getByRole("button", { name: /^Pages/ }));
    await press("+ New page");
    await opened("");
    expect(document.activeElement).toBe(title());
    expect(title()!.closest("[inert]")).toBeNull();
  });

  it("calls a page without a name Untitled, and drops the notice when dismissed", async () => {
    setup([page({ id: "p_u", title: "  ", sortKey: "a1" }), B], { path: "/p/p_u" });
    await waitFor(() => expect(title()).not.toBeNull());
    await press("Move to trash");
    expect((await screen.findByText(/^Moved “/)).textContent).toBe("Moved “Untitled” to the trash.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(notice()).toBeNull();
  });
});
