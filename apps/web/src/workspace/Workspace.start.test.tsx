// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pick } from "../ui/testing.ts";
import { memoryLocal } from "../offline/testing.ts";
import type { Page } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page, typeInto, type FakeConnection } from "./testing.ts";
import { TRASH_PATH, Workspace } from "./Workspace.tsx";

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
function setup(pages: Page[] = [A, KID, B], { path = "/", recent = [] as string[], synced = true, kept = true, account = ACCOUNT } = {}) {
  const { api, rows } = fakeWorld(pages, account, { synced });
  const { connect, made } = fakeConnector();
  const local = memoryLocal();
  for (const id of [...recent].reverse()) local.rememberRecent?.("u_1", "w_1", id);
  const visited: string[] = [];
  /** The address drawn, and how many places had been gone to by the time it was: before anyone could click on it. */
  const drawn: Array<[path: string, visited: number]> = [];
  let go: (path: string) => void = () => {};
  function World() {
    const [at, setAt] = useState(path);
    go = setAt;
    // Runs after the workspace's own, in the same drawing.
    useLayoutEffect(() => void drawn.push([at, visited.length]), [at]);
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
  return { rows, visited, drawn, made, go: (to: string) => act(() => go(to)) };
}
const title = () => screen.queryByLabelText("Page title") as HTMLInputElement | null;
const opened = (name: string) => waitFor(() => expect(title()?.value).toBe(name));
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const notice = () => screen.queryByText(/^Moved “/);

const textField = () => screen.queryByLabelText("Page text") as HTMLTextAreaElement | null;
const editorText = () => [...document.querySelectorAll(".editor .ProseMirror p")].map((p) => p.textContent);
const inEditor = () => document.activeElement?.classList.contains("ProseMirror") === true;
const openText = (connection: FakeConnection) => act(() => connection.set("open", true));
const enter = (init: object = {}) => fireEvent.keyDown(title()!, { key: "Enter", ...init });

describe("positive", () => {
  it("goes from the title to an open page's text on Enter, before anything written there", async () => {
    const { made } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    typeInto(made[0]!.doc, "Written before");
    openText(made[0]!);
    await waitFor(() => expect(editorText()).toEqual(["Written before"]));
    title()!.focus();
    // Taken by the title, so the text doesn't get the Enter too.
    expect(enter()).toBe(false);
    expect(inEditor()).toBe(true);
    expect(textField()).toBeNull();
  });

  it("keeps what is typed after the name until the page opens, then puts it in the page", async () => {
    const { made } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    title()!.focus();
    enter();
    expect(document.activeElement).toBe(textField());
    fireEvent.change(textField()!, { target: { value: "First\nSecond" } });
    openText(made[0]!);
    await waitFor(() => expect(editorText()).toEqual(["First", "Second"]));
    expect(textField()).toBeNull();
    expect(inEditor()).toBe(true);
  });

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
    await pick("New page");
    await opened("");
    expect(document.activeElement).toBe(title());
    await pick("New database");
    await waitFor(() => expect(document.activeElement).toBe(title()));
  });

  it("offers a page just trashed back, opens another meanwhile, and Undo restores it and opens it", async () => {
    const { rows } = setup(undefined, { path: "/p/p_b", recent: ["p_b", "p_kid"] });
    await opened("Beta");
    await pick("Move to trash");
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
  it("doesn't trash the page that opens next with the second press of a double-click, but does later", async () => {
    const clock = vi.spyOn(performance, "now");
    const start = performance.now();
    clock.mockReturnValue(start);
    const { rows } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    await pick("Move to trash");
    await opened("Beta");
    clock.mockReturnValue(start + 300);
    await pick("Move to trash");
    await act(async () => {});
    expect(title()?.value).toBe("Beta");
    expect(rows.latest().queue).toHaveLength(1);
    clock.mockReturnValue(start + 1000);
    await pick("Move to trash");
    await waitFor(() => expect(notice()?.textContent).toBe("Moved “Beta” to the trash."));
    clock.mockRestore();
  });

  it("stays in the title on the Enter that picks a word being composed, and on a page this person can't write", async () => {
    setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    title()!.focus();
    enter({ isComposing: true });
    enter({ keyCode: 229 });
    expect(document.activeElement).toBe(title());
    cleanup();
    const guest = { ...ACCOUNT, workspaces: [{ ...ACCOUNT.workspaces[0]!, role: "guest" as const }] };
    const { api, rows } = fakeWorld([A], guest);
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/p/p_a" navigate={() => {}} />);
    await opened("Alpha");
    title()!.focus();
    enter();
    expect(textField()).toBeNull();
  });

  it("takes no text offline, where a page may not open for hours", async () => {
    vi.stubGlobal("navigator", { ...navigator, onLine: false });
    setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    title()!.focus();
    enter();
    expect(textField()).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("doesn't open the page just trashed while the list still has it", async () => {
    const { rows, visited } = setup(undefined, { path: "/p/p_a", recent: ["p_a"] });
    await opened("Alpha");
    rows.latest().writes.trash = () => Promise.resolve();
    await pick("Move to trash");
    await opened("Beta");
    expect(visited).toEqual(["/", "replace /p/p_b"]);
  });

  it("doesn't take the keyboard from search opened before the new page was drawn", async () => {
    const { rows } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    const create = rows.latest().writes.create.bind(rows.latest().writes);
    let go: () => void = () => {};
    rows.latest().writes.create = async (...args) => {
      await new Promise<void>((r) => (go = r));
      return create(...args);
    };
    await pick("New page");
    // The button lets go at once, or a space typed now would press it again.
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const box = await screen.findByRole("combobox");
    expect(document.activeElement).toBe(box);
    act(() => go());
    await opened("");
    expect(document.activeElement).toBe(box);
  });

  it("doesn't open the page just trashed, or one inside it, though it was opened last", async () => {
    const { visited } = setup(undefined, { path: "/p/p_kid", recent: ["p_kid", "p_a"] });
    await opened("Kid");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: "Alpha" }));
    await opened("Alpha");
    await pick("Move to trash");
    await opened("Beta");
    expect(visited).toEqual(["/p/p_a", "/", "replace /p/p_b"]);
  });

  it("says the trash failed, and offers nothing back", async () => {
    const { rows } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    rows.latest().writes.trash = () => Promise.reject(new Error("The device is full."));
    await pick("Move to trash");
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
  it("chooses the page that opens in a trashed one's place as the bare address is drawn, so no click falls in between", async () => {
    const { visited, drawn } = setup(undefined, { path: "/p/p_b", recent: ["p_b", "p_kid"] });
    await opened("Beta");
    await pick("Move to trash");
    await opened("Kid");
    expect(visited).toEqual(["/", "replace /p/p_kid"]);
    // Both had been gone to when "/" was drawn, not only "/".
    expect(drawn).toEqual([["/p/p_b", 0], ["/", 2], ["/p/p_kid", 2]]);
  });

  it("opens a restored page's text, and that of a page inside it, only once the server has the restore", async () => {
    const { rows, made, go } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    await pick("Move to trash");
    await opened("Beta");
    const before = made.length;
    await press("Undo");
    await opened("Alpha");
    expect((await screen.findByText(/Bringing the page back/)).getAttribute("role")).toBe("status");
    go("/p/p_kid");
    await opened("Kid");
    expect(screen.getByText(/Bringing the page back/)).toBeTruthy();
    expect(made).toHaveLength(before);
    act(() => rows.latest().deliver());
    await waitFor(() => expect(made.slice(before).map((c) => c.pageId)).toEqual(["p_kid"]));
    expect(screen.queryByText(/Bringing the page back/)).toBeNull();
  });

  it("leaves the reader where they are when a page arrives under the template picker, or before all have", async () => {
    const { rows, visited } = setup([], { synced: false, recent: ["p_n"] });
    await pick("From a template");
    await screen.findByRole("heading", { name: "Start a page" });
    act(() => rows.latest().put("page", { id: "p_n", workspace_id: "w_1", parent_id: null, scope: "workspace", title: "New", icon: null, sort_key: "a5", trashed_at: null, created_by: "u_2" }));
    await screen.findByRole("link", { name: "New" });
    expect(visited).toEqual([]);
    cleanup();
    // The page opened last may still be on its way.
    const other = setup(undefined, { synced: false, recent: ["p_later"] });
    await screen.findByRole("link", { name: "Alpha" });
    await act(async () => {});
    expect(other.visited).toEqual([]);
  });

  it("stays on a phone's page list when the phone is turned", async () => {
    let matches = true;
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", () => ({ get matches() { return matches; }, addEventListener: (_: string, l: () => void) => listeners.add(l), removeEventListener: (_: string, l: () => void) => listeners.delete(l) }));
    const { visited } = setup();
    await screen.findByRole("link", { name: "Alpha" });
    act(() => {
      matches = false;
      for (const l of [...listeners]) l();
    });
    expect(await screen.findByText("Pick a page, or create a new one.")).toBeTruthy();
    expect(visited).toEqual([]);
  });

  it("takes the notice away with the workspace it was in", async () => {
    const two = { ...ACCOUNT, workspaces: [...ACCOUNT.workspaces, { id: "w_2", name: "Lab", role: "owner" as const }] };
    setup(undefined, { path: "/p/p_b", account: two });
    await opened("Beta");
    await pick("Move to trash");
    await waitFor(() => expect(notice()).not.toBeNull());
    await pick("Lab");
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("keeps early words while another page is open, and puts them in when the page opens later", async () => {
    const { made, go } = setup(undefined, { path: "/p/p_a" });
    await opened("Alpha");
    title()!.focus();
    enter();
    fireEvent.change(textField()!, { target: { value: "Kept" } });
    go("/p/p_b");
    await opened("Beta");
    expect(textField()).toBeNull();
    go("/p/p_a");
    await opened("Alpha");
    expect(textField()!.value).toBe("Kept");
    expect(document.activeElement).not.toBe(textField());
    openText(made.filter((c) => c.pageId === "p_a").at(-1)!);
    await waitFor(() => expect(editorText()).toEqual(["Kept"]));
    go("/p/p_b");
    go("/p/p_a");
    await opened("Alpha");
    expect(textField()).toBeNull();
  });

  it("drops the notice when the page is restored from the trash instead", async () => {
    const s = setup(undefined, { path: "/p/p_b" });
    await opened("Beta");
    await pick("Move to trash");
    await waitFor(() => expect(notice()).not.toBeNull());
    s.go(TRASH_PATH);
    await press("Restore Beta");
    await waitFor(() => expect(notice()).toBeNull());
  });

  it("has the notice's place on the page before there is a notice, so it's read out", async () => {
    setup(undefined, { path: "/p/p_b" });
    await opened("Beta");
    const place = document.querySelector("[aria-live].trashed-status")!;
    expect(place.childElementCount).toBe(0);
    await pick("Move to trash");
    await waitFor(() => expect(place.textContent).toContain("Moved “Beta”"));
  });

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
    await pick("New page");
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
    await pick("New page");
    await opened("");
    expect(document.activeElement).toBe(title());
    expect(title()!.closest("[inert]")).toBeNull();
  });

  it("calls a page without a name Untitled, and drops the notice when dismissed", async () => {
    setup([page({ id: "p_u", title: "  ", sortKey: "a1" }), B], { path: "/p/p_u" });
    await waitFor(() => expect(title()).not.toBeNull());
    await pick("Move to trash");
    expect((await screen.findByText(/^Moved “/)).textContent).toBe("Moved “Untitled” to the trash.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(notice()).toBeNull();
  });
});
