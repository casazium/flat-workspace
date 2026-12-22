// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offered, offeredBeside, pick, pickNow, workspaceInUse, workspacesListed } from "../ui/testing.ts";
import * as Y from "yjs";
import { memoryLocal } from "../offline/testing.ts";
import type { FakeRows } from "../rows/testing.ts";
import { ApiError, type Account, type Page } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The Private section and switching workspaces (M2 PR 10c). Private pages reach the device only for their owner
 * (powersync/sync-config.yaml, `own_rows`); these tests put them in the rows as that bucket would.
 */
afterEach(cleanup);

const TWO: Account = {
  user: ACCOUNT.user,
  workspaces: [
    { id: "w_1", name: "Studio", role: "member" },
    { id: "w_2", name: "Lab", role: "owner" },
  ],
};
type Options = { path?: string; account?: Account; local?: ReturnType<typeof memoryLocal> };
function setup(pages: Page[] = [page({ id: "p_a", title: "Alpha" })], { path = "/", account = ACCOUNT, local }: Options = {}) {
  const { api, rows } = fakeWorld(pages, account);
  const { connect, made } = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={connect} rows={rows} path={at} navigate={(p) => visited.push(p)} {...(local === undefined ? {} : { local })} />;
  const rendered = render(view(path));
  return { api, rows, made, visited, rendered, go: (at: string) => rendered.rerender(view(at)) };
}
/** A page as the server's sync would put it on the device. */
const put = (rows: FakeRows, id: string, over: Record<string, string | null> = {}) =>
  act(() => rows.put("page", { id, workspace_id: "w_1", parent_id: null, scope: "workspace", title: id, icon: null, sort_key: "a5", trashed_at: null, created_by: "u_1", ...over }));
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
const privateSection = () => within(sidebar()).getByRole("region", { name: "Private" });
const privateLinks = () => within(privateSection()).queryAllByRole("link").map((a) => a.textContent);
const workspaceLinks = () =>
  within(sidebar())
    .queryAllByRole("link")
    .filter((a) => a.getAttribute("href")?.startsWith("/p/") === true && !privateSection().contains(a))
    .map((a) => a.textContent);

describe("positive", () => {
  it("shows the member's Private pages in their own section, apart from the workspace's, with a note on each one opened", async () => {
    const { rows, go } = setup();
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    expect(privateSection().textContent).toContain("Pages here are yours alone: nobody else in the workspace sees them.");
    put(rows.latest(), "p_draft", { scope: "private", title: "Draft" });
    put(rows.latest(), "p_notes", { scope: "private", title: "Notes", parent_id: "p_draft" });
    await waitFor(() => expect(privateLinks()).toEqual(["Draft", "Notes"]));
    expect(workspaceLinks()).toEqual(["Alpha"]);
    expect(privateSection().textContent).not.toContain("Pages here are yours alone");
    go("/p/p_notes");
    expect((await screen.findByRole("note")).textContent).toBe("Private: only you can see this page.");
    expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Notes");
    go("/p/p_a");
    await waitFor(() => expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Alpha"));
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("makes a new Private page, and a page inside a Private page, in the Private section", async () => {
    const { rows, visited } = setup();
    await pick("New private page");
    await waitFor(() => expect(visited).toHaveLength(1));
    const top = decodeURIComponent(visited[0]!.slice(3));
    await waitFor(() => expect(privateLinks()).toEqual(["Untitled"]));
    fireEvent.click(within(privateSection()).getByRole("button", { name: "New page inside Untitled" }));
    await waitFor(() => expect(visited).toHaveLength(2));
    const db = rows.latest().db;
    expect(db.prepare("SELECT id, parent_id AS parentId, scope FROM page WHERE scope = 'private' ORDER BY parent_id IS NOT NULL").all()).toEqual([
      { id: top, parentId: null, scope: "private" },
      { id: decodeURIComponent(visited[1]!.slice(3)), parentId: top, scope: "private" },
    ]);
    expect(workspaceLinks()).toEqual(["Alpha"]);
    expect(rows.latest().queue.map((q) => q.op)).toEqual(["PUT", "PUT"]);
  });

  it("switches to another of the account's workspaces, its pages and Private section, and opens it next time", async () => {
    const local = memoryLocal();
    const { api, rows, visited } = setup(undefined, { account: TWO, local });
    await waitFor(() => expect(workspacesListed()).toEqual(["Lab", "Studio *"]));
    put(rows.latest(), "p_lab", { workspace_id: "w_2", title: "Lab notes" });
    put(rows.latest(), "p_lab_mine", { workspace_id: "w_2", scope: "private", title: "Lab draft" });
    put(rows.latest(), "p_studio_mine", { scope: "private", title: "Studio draft" });
    await waitFor(() => expect(privateLinks()).toEqual(["Studio draft"]));
    pickNow("Lab");
    // Nothing of Studio shows while Lab's rows are read.
    expect(workspaceLinks()).toEqual([]);
    expect(privateLinks()).toEqual([]);
    await waitFor(() => expect(workspaceLinks()).toEqual(["Lab notes"]));
    expect(privateLinks()).toEqual(["Lab draft"]);
    expect(workspaceInUse()).toBe("Lab");
    expect(api.workspace()).toBe("w_2");
    expect(local.lastWorkspace("u_1")).toBe("w_2");
    // Studio's first page as it opened (decision 0124), then the switch.
    expect(visited).toEqual(["/p/p_a", "/"]);
    // Still the one rows database: a switch reads another workspace from it, nothing more.
    expect(rows.made).toHaveLength(1);
    expect(rows.latest().state.closed).toBe(false);
  });

  it("lists a trashed Private page as Private, and puts it back in the Private section on restore", async () => {
    const { rows } = setup();
    // As newer browsers do, it returns a promise, which mustn't become an effect's cleanup.
    const shown = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation((() => Promise.resolve()) as unknown as () => void);
    fireEvent.click(await screen.findByRole("button", { name: "Trash" }));
    put(rows.latest(), "p_draft", { scope: "private", title: "Draft", trashed_at: "2026-12-08T00:00:00Z" });
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Trash" })).getByRole("listitem").textContent).toBe("DraftPrivateRestore"));
    const trash = screen.getByRole("list", { name: "Trash" });
    // It opens below its button, at the end of the page list: brought into view as it opens and once its pages are read
    // (decision 0123), and not again as they change.
    expect(shown.mock.contexts).toHaveLength(2);
    expect(shown.mock.contexts[1]).toBe(trash);
    put(rows.latest(), "p_draft2", { scope: "private", title: "Second", trashed_at: "2026-12-08T00:00:01Z" });
    await waitFor(() => expect(within(trash).getAllByRole("listitem")).toHaveLength(2));
    expect(shown).toHaveBeenCalledTimes(2);
    shown.mockRestore();
    fireEvent.click(within(within(trash).getByText("Draft").closest("li")!).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(privateLinks()).toEqual(["Draft"]));
  });
});

describe("positive, names", () => {
  it("names a Private page in a page link and in the \"couldn't save\" list", async () => {
    const { rows, made, go } = setup(undefined, { path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    put(rows.latest(), "p_draft", { scope: "private", title: "Draft" });
    await waitFor(() => expect(privateLinks()).toEqual(["Draft"]));
    const { jsonToYDoc } = await import("@workspace/editor");
    Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "pageLink", attrs: { id: "b_l", pageId: "p_draft" } }] })));
    act(() => made[0]!.set("open", true));
    await waitFor(() => expect(document.querySelector('[data-type="page-link"] a')?.textContent).toContain("Draft"));
    go("/");
    await act(() =>
      rows.latest().refuse([{ id: "o_1", table: "page", rowId: "p_draft", op: "PATCH", data: { title: "Plan" }, status: "rejected:forbidden", reason: null, at: "2026-12-08T00:00:00Z" }]),
    );
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByRole("listitem").textContent).toContain("Renaming “Draft” to “Plan”");
  });
});

describe("negative", () => {
  it("gives a guest no Private section, and a one-workspace account no list of workspaces", async () => {
    setup([page({ id: "p_s", title: "Shared" })], { account: { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] } });
    await waitFor(() => expect(within(sidebar()).getAllByRole("link").map((a) => a.textContent)).toEqual(["Inbox", "Shared", "Settings"]));
    expect(within(sidebar()).queryByRole("region", { name: "Private" })).toBeNull();
    expect(offered("New private page")).toBe(false);
    expect(offeredBeside("Settings")).toEqual(["Settings", "Sign out"]);
    expect(within(sidebar()).getByText("Studio").tagName).toBe("STRONG");
  });

  it("keeps another workspace's Private pages out of this one's section, and doesn't open them here", async () => {
    const { rows, go } = setup(undefined, { account: TWO });
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    put(rows.latest(), "p_far", { workspace_id: "w_2", scope: "private", title: "Far" });
    expect(privateLinks()).toEqual([]);
    go("/p/p_far");
    expect(await screen.findByText("This page isn't in the workspace. It may be in the trash.")).toBeTruthy();
  });

  it("opens the first workspace when the one remembered is no longer the account's, and the rows' role, not the old one, after a switch", async () => {
    const local = memoryLocal();
    local.rememberWorkspace("u_1", "w_gone");
    const { api, rows } = setup(undefined, { account: TWO, local });
    await waitFor(() => expect(workspaceInUse()).toBe("Studio"));
    expect(api.workspace()).toBe("w_1");
    // Made a guest in Lab since the account was read: the rows say so, and a guest has no Private section there.
    await act(async () => rows.latest().put("workspace_member", { id: "m_w_2_u_1", workspace_id: "w_2", user_id: "u_1", role: "guest" }));
    pickNow("Lab");
    await waitFor(() => expect(workspaceInUse()).toBe("Lab"));
    expect(within(sidebar()).queryByRole("region", { name: "Private" })).toBeNull();
    expect(offered("New page")).toBe(false);
  });

  it("offers the account's other workspaces once removed from this one, and opens one when asked", async () => {
    const local = memoryLocal();
    const { rows, visited } = setup(undefined, { account: TWO, local });
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    act(() => rows.latest().remove("workspace_member", "m_w_1_u_1"));
    act(() => rows.latest().finishSync());
    const others = await screen.findByRole("list", { name: "Your other workspaces" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No longer in Studio");
    fireEvent.click(within(others).getByRole("button", { name: "Open Lab" }));
    // At once, not after the next read of the rows: Lab is a workspace the account is in.
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
    await waitFor(() => expect(within(sidebar()).getByText("Lab")).toBeTruthy());
    expect(local.lastWorkspace("u_1")).toBe("w_2");
    expect(visited).toEqual(["/p/p_a", "/"]);
  });

  it("doesn't call a workspace just joined one the account was removed from, though this device synced before", async () => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    // The server has the new one; the rows on this device, from an earlier visit, don't yet.
    api.account = async () => ({ ...ACCOUNT, workspaces: [...ACCOUNT.workspaces, { id: "w_new", name: "Just joined", role: "member" }] });
    const local = memoryLocal();
    local.rememberWorkspace(null, "w_new");
    const visited: string[] = [];
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={(p) => visited.push(p)} local={local} />);
    const name = await within(await screen.findByRole("navigation", { name: "Pages" })).findByText("Just joined");
    await act(async () => await new Promise((r) => setTimeout(r, 20)));
    // A sync can end before the new membership has reached the sync service.
    act(() => rows.latest().finishSync());
    await act(async () => await new Promise((r) => setTimeout(r, 20)));
    expect(rows.latest().synced()).toBe(true);
    expect(name.isConnected).toBe(true);
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
    // Nor one without pages, to start from a template.
    expect(screen.queryByRole("heading", { name: "Start a page" })).toBeNull();
    // It comes with its pages, and one of them opens.
    act(() =>
      rows.latest().batch(() => {
        rows.latest().put("workspace", { id: "w_new", name: "Just joined" });
        rows.latest().put("workspace_member", { id: "m_w_new_u_1", workspace_id: "w_new", user_id: "u_1", role: "member" });
        rows.latest().put("page", { id: "p_new", workspace_id: "w_new", parent_id: null, scope: "workspace", title: "Welcome", icon: null, sort_key: "a1", trashed_at: null, created_by: "u_2" });
      }),
    );
    await waitFor(() => expect(visited).toEqual(["/p/p_new"]));
    expect(screen.queryByRole("heading", { name: "Start a page" })).toBeNull();
  });

  it.each(["says they aren't in it", "can't be reached"])("says so of a workspace this device never had once the server %s", async (answer) => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const both = { ...ACCOUNT, workspaces: [...ACCOUNT.workspaces, { id: "w_new", name: "Just joined", role: "member" as const }] };
    api.account = async () => both;
    const local = memoryLocal();
    local.rememberWorkspace(null, "w_new");
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} local={local} />);
    const name = await within(await screen.findByRole("navigation", { name: "Pages" })).findByText("Just joined");
    await act(async () => await new Promise((r) => setTimeout(r, 20)));
    expect(name.isConnected).toBe(true);
    api.account = async () => {
      if (answer === "can't be reached") throw new Error("offline");
      return ACCOUNT;
    };
    act(() => rows.latest().finishSync());
    expect(await screen.findByRole("heading", { name: "No longer in Just joined" })).toBeTruthy();
  });

  it("doesn't let a late answer from the server take back a workspace that has arrived since", async () => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const both = { ...ACCOUNT, workspaces: [...ACCOUNT.workspaces, { id: "w_new", name: "Just joined", role: "member" as const }] };
    let answer: ((a: Account) => void) | null = null;
    let asked = 0;
    api.account = () => (asked++ === 0 ? Promise.resolve(both) : new Promise((r) => (answer = r)));
    const local = memoryLocal();
    local.rememberWorkspace(null, "w_new");
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} local={local} />);
    await within(await screen.findByRole("navigation", { name: "Pages" })).findByText("Just joined");
    await waitFor(() => expect(answer).not.toBeNull());
    act(() =>
      rows.latest().batch(() => {
        rows.latest().put("workspace", { id: "w_new", name: "Just joined" });
        rows.latest().put("workspace_member", { id: "m_w_new_u_1", workspace_id: "w_new", user_id: "u_1", role: "member" });
        rows.latest().put("page", { id: "p_new", workspace_id: "w_new", parent_id: null, scope: "workspace", title: "Welcome", icon: null, sort_key: "a1", trashed_at: null, created_by: "u_2" });
      }),
    );
    await waitFor(() => expect(workspaceLinks()).toEqual(["Welcome"]));
    await act(async () => answer!(ACCOUNT));
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
    expect(workspaceLinks()).toEqual(["Welcome"]);
  });

  it("asks about unsent changes when signing out of a workspace no longer theirs", async () => {
    const { api, rows } = setup();
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    act(() => rows.latest().remove("workspace_member", "m_w_1_u_1"));
    act(() => rows.latest().finishSync());
    await screen.findByRole("heading", { name: "No longer in Studio" });
    rows.made[0]!.rows.unsent = async () => 2;
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const ask = await screen.findByRole("alertdialog", { name: "Sign out with unsaved changes" });
    expect(ask.textContent).toContain("2 changes on this device haven't reached the server yet.");
    expect(api.calls).not.toContain("signOut");
    fireEvent.click(within(ask).getByRole("button", { name: "Sign out anyway" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect(api.calls).toContain("signOut");
  });

  it("offers no other workspace when removed from the only one", async () => {
    const { rows } = setup();
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    act(() => rows.latest().remove("workspace_member", "m_w_1_u_1"));
    act(() => rows.latest().finishSync());
    await screen.findByRole("heading", { name: "No longer in Studio" });
    expect(screen.queryByRole("list", { name: "Your other workspaces" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("closes the trash, clears an error and leaves the open page when switching, and choosing the open workspace again does nothing", async () => {
    const { rows, visited } = setup(undefined, { account: TWO, path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    await screen.findByRole("list", { name: "Trash" });
    rows.latest().failNextWrite();
    pickNow("New page");
    await screen.findByRole("alert");
    pickNow("Studio");
    expect(visited).toEqual([]);
    expect(screen.getByRole("alert")).toBeTruthy();
    pickNow("Lab");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Trash" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(visited).toEqual(["/"]);
  });

  it("lists the workspaces once a second workspace arrives, and names a workspace without a name", async () => {
    const { rows } = setup();
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    expect(workspacesListed()).toEqual([]);
    act(() =>
      rows.latest().batch(() => {
        rows.latest().put("workspace", { id: "w_3", name: "  ", links_enabled: 1 });
        rows.latest().put("workspace_member", { id: "m_w_3_u_1", workspace_id: "w_3", user_id: "u_1", role: "member" });
      }),
    );
    await waitFor(() => expect(workspacesListed()).toEqual(["Untitled workspace", "Studio *"]));
  });

  it("switches offline, from the device's rows alone", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], TWO);
    api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} local={local} />);
    // Offline, with nothing remembered, the first of the device's workspaces by name opens: Lab.
    await waitFor(() => expect(workspaceInUse()).toBe("Lab"));
    expect(workspaceLinks()).toEqual([]);
    pickNow("Studio");
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    expect(screen.getByText("Offline: showing the pages saved on this device.")).toBeTruthy();
    expect(api.workspace()).toBe("w_1");
    expect(local.lastWorkspace("u_1")).toBe("w_1");
  });

  it("shows a Private page made offline as saving, with its Private note, until the server has it", async () => {
    const { rows, go, visited, made } = setup();
    await pick("New private page");
    await waitFor(() => expect(visited).toHaveLength(1));
    go(visited[0]!);
    expect((await screen.findByRole("status")).textContent).toContain("Saving the new page.");
    expect(screen.getByRole("note").textContent).toBe("Private: only you can see this page.");
    expect(made).toHaveLength(0);
    act(() => rows.latest().deliver());
    await waitFor(() => expect(made).toHaveLength(1));
  });

  it("keeps a Unicode Private title whole, and hides a Private subpage whose parent is trashed", async () => {
    const { rows } = setup();
    await waitFor(() => expect(workspaceLinks()).toEqual(["Alpha"]));
    put(rows.latest(), "p_top", { scope: "private", title: "日本語 🧪", sort_key: "a1" });
    put(rows.latest(), "p_under", { scope: "private", title: "Under", parent_id: "p_top", sort_key: "a2" });
    await waitFor(() => expect(privateLinks()).toEqual(["日本語 🧪", "Under"]));
    await act(() => rows.latest().writes.trash("p_top"));
    await waitFor(() => expect(privateLinks()).toEqual([]));
    expect(privateSection().textContent).toContain("Pages here are yours alone");
  });
});
