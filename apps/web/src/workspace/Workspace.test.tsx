// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ApiError, type Account, type Page } from "./api.ts";
import { memoryLocal } from "../offline/testing.ts";
import { fakeOpenRows, mirror, sqliteRows } from "../rows/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page, typeInto } from "./testing.ts";
import { pageIdOf, pagePath, reconcile, SCHEMA, Workspace } from "./Workspace.tsx";

afterEach(cleanup);

/** A copy holding an empty body, as a page saved before anything was typed. */
const EMPTY = Y.encodeStateAsUpdate(new Y.Doc());
const ALPHA_BETA = () => [page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: "Beta" })];
const GUEST: Account = { ...ACCOUNT, user: { id: "u_g", email: "gil@example.test", name: "Gil" }, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] };

type SetupOptions = { path?: string; account?: Account | null; synced?: boolean; local?: ReturnType<typeof memoryLocal> };
function setup(pages: Page[] = ALPHA_BETA(), { path = "/", account = ACCOUNT, synced = true, local }: SetupOptions = {}) {
  const { api, rows } = fakeWorld(pages, account, { synced });
  const { connect, made } = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={connect} rows={rows} path={at} navigate={(p) => visited.push(p)} {...(local === undefined ? {} : { local })} />;
  const rendered = render(view(path));
  const go = (p: string) => rendered.rerender(view(p));
  return { api, rows, made, visited, go, rendered };
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
/** The sidebar's pages: its links to pages, not the footer's to screens such as Import. */
const links = () =>
  within(sidebar())
    .queryAllByRole("link")
    .filter((a) => a.getAttribute("href")?.startsWith("/p/") === true)
    .map((a) => a.textContent);

describe("positive", () => {
  it("lists the workspace's pages from the synced rows, and who is signed in", async () => {
    const { rows } = setup();
    await screen.findByText("Studio");
    expect(within(sidebar()).getByText("Ada")).toBeTruthy();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    expect(screen.getByText("Pick a page, or create a new one.")).toBeTruthy();
    expect(rows.made.map((m) => m.userId)).toEqual(["u_1"]);
    // Every other person's rows database on this device goes when this one opens.
    expect(rows.swept).toEqual(["u_1"]);
  });

  it("opens a page from its path: title, editor connection and saved state", async () => {
    const { made } = setup(undefined, { path: "/p/p_b" });
    expect(((await screen.findByLabelText("Page title")) as HTMLInputElement).value).toBe("Beta");
    // The editor connects in an effect after the title renders, so a loaded runner can see the title first.
    await waitFor(() => expect(made.map((c) => c.pageId)).toEqual(["p_b"]));
    expect(within(sidebar()).getByRole("link", { name: "Beta" }).getAttribute("aria-current")).toBe("page");
    act(() => made[0]!.set("open", true));
    expect(screen.getByRole("status").textContent).toBe("Saved");
  });

  it("creates a page, and a page inside another, on the device, queues each for the server, and lists them at once", async () => {
    const { api, rows, visited } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    fireEvent.click(await screen.findByRole("button", { name: "New page inside Alpha" }));
    await waitFor(() => expect(visited).toHaveLength(2));
    const device = rows.latest();
    expect(device.queue.map((q) => q.op)).toEqual(["PUT", "PUT"]);
    expect(visited).toEqual(device.queue.map((q) => pagePath(q.id)));
    const made = device.db.prepare("SELECT id, parent_id AS parentId, scope, title, sort_key AS sortKey, created_by AS createdBy FROM page WHERE id = ? OR id = ?").all(device.queue[0]!.id, device.queue[1]!.id) as Array<Record<string, string | null>>;
    const top = made.find((m) => m["parentId"] === null)!;
    const inside = made.find((m) => m["parentId"] === "p_a")!;
    // Last among the top-level pages, first inside Alpha; the server says who made it.
    expect(top["sortKey"]! > api.pages[1]!.sortKey).toBe(true);
    expect(inside).toMatchObject({ scope: "workspace", title: "", sortKey: "a0000", createdBy: null });
    await waitFor(() => expect(links()).toEqual(["Alpha", "Untitled", "Beta", "Untitled"]));
    // Nothing went through M1's routes.
    expect(api.calls).toEqual([]);
  });

  it("renames a page on Enter, moves it to the trash, and restores it, on the device", async () => {
    const { api, rows, visited, go } = setup(undefined, { path: "/p/p_a" });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "Alpha plan" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(within(sidebar()).queryByRole("link", { name: "Alpha plan" })).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(visited).toContain("/"));
    go("/");
    await waitFor(() => expect(within(sidebar()).queryByRole("link", { name: "Alpha plan" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    const trash = await screen.findByRole("list", { name: "Trash" });
    fireEvent.click(await within(trash).findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(within(sidebar()).queryByRole("link", { name: "Alpha plan" })).not.toBeNull());
    expect(rows.latest().queue).toEqual([
      { op: "PATCH", id: "p_a" },
      { op: "PATCH", id: "p_a" },
      { op: "PATCH", id: "p_a" },
    ]);
    expect(rows.latest().db.prepare("SELECT title, trashed_at AS trashedAt FROM page WHERE id = 'p_a'").get()).toEqual({ title: "Alpha plan", trashedAt: null });
    expect(api.calls).toEqual([]);
  });

  it("shows changes made elsewhere as PowerSync brings them, the open page's title included", async () => {
    const { rows } = setup(undefined, { path: "/p/p_a" });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    act(() => rows.latest().put("page", { id: "p_a", workspace_id: "w_1", scope: "workspace", title: "Renamed elsewhere", icon: null, parent_id: null, sort_key: "a0000", trashed_at: null, created_by: "u_2" }));
    await waitFor(() => expect(title.value).toBe("Renamed elsewhere"));
    act(() => rows.latest().put("page", { id: "p_new", workspace_id: "w_1", scope: "workspace", title: "Gamma", icon: null, parent_id: null, sort_key: "z", trashed_at: null, created_by: "u_2" }));
    await waitFor(() => expect(links()).toEqual(["Renamed elsewhere", "Beta", "Gamma"]));
  });

  it("follows sidebar links through navigate, without a full page load", async () => {
    const { visited } = setup();
    fireEvent.click(await screen.findByRole("link", { name: "Beta" }));
    expect(visited).toEqual(["/p/p_b"]);
  });

  it("shows a guest the pages shared with them, read-only, with nothing to create or trash (they may look in the trash)", async () => {
    const { api, made } = setup(undefined, { path: "/p/p_a", account: GUEST });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    expect(title.readOnly).toBe(true);
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    expect(screen.queryByRole("button", { name: "+ New page" })).toBeNull();
    expect(screen.queryByRole("button", { name: /New page inside/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Move to trash" })).toBeNull();
    expect(screen.getByRole("region", { name: "Shared with you" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Private" })).toBeNull();
    expect(made.map((c) => c.pageId)).toEqual(["p_a"]);
    fireEvent.change(title, { target: { value: "Mine now" } });
    fireEvent.blur(title);
    expect(api.calls).toEqual([]);
  });
});

describe("positive, links", () => {
  it("names people and pages for mentions and links from the rows, and opens a linked page through navigate", async () => {
    const { made, visited, rows } = setup(undefined, { path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    act(() => rows.latest().put("legacy_member", { id: "m_old", workspace_id: "w_1", name: "Old Friend" }));
    const doc = made[0]!.doc;
    const { jsonToYDoc } = await import("@workspace/editor");
    Y.applyUpdate(
      doc,
      Y.encodeStateAsUpdate(
        jsonToYDoc({
          type: "doc",
          content: [
            { type: "pageLink", attrs: { id: "b_l", pageId: "p_b" } },
            { type: "paragraph", attrs: { id: "b_m" }, content: [{ type: "mention", attrs: { kind: "user", targetId: "u_1" } }] },
            { type: "paragraph", attrs: { id: "b_o" }, content: [{ type: "mention", attrs: { kind: "user", targetId: "m_old" } }] },
          ],
        }),
      ),
    );
    act(() => made[0]!.set("open", true));
    await waitFor(() => expect([...document.querySelectorAll('[data-type="mention"]')].map((m) => m.textContent)).toEqual(["@Ada", "@Old Friend"]));
    const link = document.querySelector<HTMLAnchorElement>('[data-type="page-link"] a')!;
    expect(link.textContent).toContain("Beta");
    link.click();
    expect(visited).toEqual(["/p/p_b"]);
  });
});

describe("positive, local copies", () => {
  it("drops copies from other schemas on open, names each page's copy by user, and on sign-out deletes the rows and the user's copies", async () => {
    const local = memoryLocal();
    local.stored.set("fw1:u_1:oldschema:p_a", EMPTY);
    const { rows } = setup([page({ id: "p_a", title: "Alpha" })], { path: "/p/p_a", local });
    await screen.findByLabelText("Page title");
    await waitFor(() => expect(local.stored.has("fw1:u_1:oldschema:p_a")).toBe(false));
    await waitFor(() => expect(local.log.some((l) => /^open fw1:u_1:[0-9a-z]+:p_a$/.test(l))).toBe(true));
    local.stored.set(`fw1:u_2:${SCHEMA}:p_a`, EMPTY);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect([...local.stored.keys()]).toEqual([`fw1:u_2:${SCHEMA}:p_a`]);
    expect(rows.latest().state.cleared).toBe(true);
    expect(local.recall()).toBeNull();
    // Signed out, the device keeps nobody's rows: whatever couldn't be deleted at once goes on the next load.
    expect(rows.swept).toEqual(["u_1", null]);
  });

  it("deletes copies of pages no longer in the rows after each full sync, keeping the rest and other people's unsaved ones", async () => {
    const local = memoryLocal();
    for (const name of [`fw1:u_1:${SCHEMA}:p_a`, `fw1:u_1:${SCHEMA}:p_gone`, `fw1:u_1:${SCHEMA}:p_other_ws`, `fw1:u_2:${SCHEMA}:p_gone`]) local.stored.set(name, EMPTY);
    // Another person's copy with edits the server hasn't saved: sign-in spares it (M2 PR 13d), and so does reconciling.
    local.markUnsent(`fw1:u_2:${SCHEMA}:p_gone`, true);
    const { rows } = setup(undefined, { local });
    await waitFor(() => expect(local.stored.has(`fw1:u_1:${SCHEMA}:p_gone`)).toBe(false));
    // A page in another workspace is in the rows too, so its copy stays.
    expect(local.stored.has(`fw1:u_1:${SCHEMA}:p_other_ws`)).toBe(false);
    local.stored.set(`fw1:u_1:${SCHEMA}:p_other_ws`, EMPTY);
    act(() => rows.latest().put("page", { id: "p_other_ws", workspace_id: "w_9", scope: "workspace", title: "Elsewhere", icon: null, parent_id: null, sort_key: "a", trashed_at: null, created_by: "u_1" }));
    act(() => rows.latest().remove("page", "p_b"));
    local.stored.set(`fw1:u_1:${SCHEMA}:p_b`, EMPTY);
    act(() => rows.latest().finishSync());
    await waitFor(() => expect(local.stored.has(`fw1:u_1:${SCHEMA}:p_b`)).toBe(false));
    expect([...local.stored.keys()].sort()).toEqual([`fw1:u_1:${SCHEMA}:p_a`, `fw1:u_1:${SCHEMA}:p_other_ws`, `fw1:u_2:${SCHEMA}:p_gone`]);
  });

  it("reconciles when the server closes a page for lost access", async () => {
    const local = memoryLocal();
    const { rows, made } = setup(undefined, { path: "/p/p_a", local });
    await screen.findByLabelText("Page title");
    act(() => rows.latest().remove("page", "p_b"));
    local.stored.set(`fw1:u_1:${SCHEMA}:p_b`, EMPTY);
    // The title can show before the page's connection is made, on a slow runner.
    await waitFor(() => expect(made.length).toBeGreaterThan(0));
    act(() => made[0]!.set("revoked"));
    await waitFor(() => expect(local.stored.has(`fw1:u_1:${SCHEMA}:p_b`)).toBe(false));
  });
});

describe("positive, offline", () => {
  it("opens from the device's rows for whoever signed in last when the server can't be reached, and says so", async () => {
    const local = memoryLocal();
    const first = setup([page({ id: "p_a", title: "Alpha" })], { local });
    await waitFor(() => expect(links()).toEqual(["Alpha"]));
    expect(local.recall()).toEqual({ user: { id: "u_1", name: "Ada" } });
    first.rendered.unmount();
    expect(first.rows.latest().state.closed).toBe(true);
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toBe("Offline: showing the pages saved on this device.");
    expect(rows.made.map((m) => m.userId)).toEqual(["u_1"]);
    // Requests made once the network is back name the workspace that opened.
    expect(api.workspace()).toBe("w_1");
  });

  it("forgets who signed in when the server says the session has ended", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    setup([], { account: null, local });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(local.recall()).toBeNull();
  });

  it("still fails plainly offline with nothing saved, with no workspace on the device, or on a server error", async () => {
    const local = memoryLocal();
    const offline = fakeWorld();
    offline.api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    const view = render(<Workspace api={offline.api} connect={fakeConnector().connect} rows={offline.rows} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("can't reach the server")).toBeTruthy();
    view.unmount();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const empty = fakeOpenRows();
    const again = render(<Workspace api={offline.api} connect={fakeConnector().connect} rows={empty} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("can't reach the server")).toBeTruthy();
    expect(empty.made.map((m) => m.userId)).toEqual(["u_1"]);
    again.unmount();
    const broken = fakeWorld();
    broken.api.account = async () => Promise.reject(new ApiError(500, "internal error"));
    render(<Workspace api={broken.api} connect={fakeConnector().connect} rows={broken.rows} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("internal error")).toBeTruthy();
    expect(broken.rows.made).toHaveLength(0);
  });
});

describe("positive, accounts", () => {
  it("signs in with an emailed code from the signed-out view, then opens the workspace", async () => {
    const { api } = setup([page({ id: "p_a", title: "Alpha" })], { account: null });
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    fireEvent.change(await screen.findByLabelText("Sign-in code"), { target: { value: "1234 5678" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("link", { name: "Alpha" })).toBeTruthy();
    expect(api.calls).toEqual(["code ada@example.test", "sign in ada@example.test 12345678"]);
    expect(api.workspace()).toBe("w_1");
  });

  it("opens the workspace this user opened last on the device, or one an invite just joined, and remembers it per user", async () => {
    const two = { ...ACCOUNT, workspaces: [...ACCOUNT.workspaces, { id: "w_2", name: "Lab", role: "admin" as const }] };
    const local = memoryLocal();
    local.rememberWorkspace("u_1", "w_2");
    const first = setup([], { account: two, local });
    expect(await screen.findByText("Lab")).toBeTruthy();
    expect(first.api.workspace()).toBe("w_2");
    first.rendered.unmount();
    // Another person on the same device has their own.
    expect(local.lastWorkspace("u_other")).toBeNull();
    const joined = memoryLocal();
    joined.rememberWorkspace(null, "w_2");
    const second = setup([], { account: two, local: joined });
    expect(await screen.findByText("Lab")).toBeTruthy();
    second.rendered.unmount();
    const fresh = memoryLocal();
    setup([], { account: two, local: fresh });
    expect(await screen.findByText("Studio")).toBeTruthy();
    expect(fresh.lastWorkspace("u_1")).toBe("w_1");
  });
});

describe("negative", () => {
  it("asks for an email address when there is no session, and checks it before asking for a code", async () => {
    const { api } = setup([], { account: null });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "not an address" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter your email address.");
    expect(api.calls).toEqual([]);
  });

  it("explains an account that is in no workspace, keeps nothing of theirs on the device, and lets it sign out", async () => {
    const local = memoryLocal();
    local.stored.set(`fw1:u_1:${SCHEMA}:p_was_mine`, EMPTY);
    local.stored.set(`fw1:u_2:${SCHEMA}:p_theirs`, EMPTY);
    const { api, rows } = setup([], { account: { ...ACCOUNT, workspaces: [] }, local });
    expect(await screen.findByRole("heading", { name: "No workspace yet" })).toBeTruthy();
    expect(screen.getByText("ada@example.test")).toBeTruthy();
    expect(api.workspace()).toBeNull();
    // Another person's copy goes too, as it held nothing unsaved (M2 PR 13d).
    await waitFor(() => expect([...local.stored.keys()]).toEqual([]));
    expect(rows.made).toHaveLength(0);
    expect(rows.swept).toEqual([null]);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(api.calls).toEqual(["signOut"]);
  });

  it("asks for the beta terms before opening anything, then opens the workspace once they're accepted (decision 0107)", async () => {
    const { api, rows } = setup([], { account: { ...ACCOUNT, termsAccepted: false } });
    expect(await screen.findByRole("heading", { name: "Before you continue" })).toBeTruthy();
    expect(api.workspace()).toBeNull();
    expect(rows.made).toHaveLength(0);
    fireEvent.click(screen.getByLabelText(/I agree to the/));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("navigation", { name: "Pages" })).toBeTruthy();
    expect(api.calls[0]).toMatch(/^accept terms \d{4}-\d{2}-\d{2}$/);
    expect(api.workspace()).toBe("w_1");
  });

  it("lets someone who won't accept the terms sign out from the question, and keeps nothing of theirs on the device", async () => {
    const local = memoryLocal();
    local.stored.set(`fw1:u_1:${SCHEMA}:p_kept_from_before`, EMPTY);
    const { api, rows } = setup([], { account: { ...ACCOUNT, termsAccepted: false }, local });
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(api.calls).toEqual(["signOut"]);
    await waitFor(() => expect([...local.stored.keys()]).toEqual([]));
    expect(rows.swept).toContain(null);
  });

  it("lets someone who won't accept the terms delete their account from the question", async () => {
    const { api } = setup([], { account: { ...ACCOUNT, termsAccepted: false } });
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(api.calls).toEqual(["delete account", "signOut"]);
  });

  it("lets an account in no workspace delete itself, then clears the device (M7 PR 4)", async () => {
    const { api } = setup([], { account: { ...ACCOUNT, workspaces: [] } });
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(api.calls).toEqual(["delete account", "signOut"]);
  });

  it("shows a sign-out that fails from the no-workspace view, and stays there", async () => {
    const { api } = fakeWorld([], { ...ACCOUNT, workspaces: [] });
    api.signOut = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    const failing = fakeOpenRows(() => {
      const r = sqliteRows();
      r.clear = async () => Promise.reject(new Error("can't delete"));
      return r;
    });
    render(<Workspace api={api} connect={fakeConnector().connect} rows={failing} path="/" navigate={() => {}} local={{ ...memoryLocal(), purge: async () => Promise.reject(new Error("blocked")) }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toBe("can't reach the server");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No workspace yet");
  });

  it("doesn't reopen a remembered workspace the account has left", async () => {
    const local = memoryLocal();
    local.rememberWorkspace("u_1", "w_gone");
    const { api } = setup([], { local });
    expect(await screen.findByText("Studio")).toBeTruthy();
    expect(api.workspace()).toBe("w_1");
    expect(local.lastWorkspace("u_1")).toBe("w_1");
  });

  it("says when the workspace can't load, and when an action fails", async () => {
    const broken = fakeWorld();
    broken.api.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    const view = render(<Workspace api={broken.api} connect={fakeConnector().connect} rows={broken.rows} path="/" navigate={() => {}} />);
    expect((await screen.findByText("can't reach the server")).className).toBe("problem");
    view.unmount();
    const { api, rows } = fakeWorld(ALPHA_BETA());
    const visited: string[] = [];
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={(p) => visited.push(p)} />);
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    rows.latest().failNextWrite();
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    expect((await screen.findByRole("alert")).textContent).toBe("the database is closed");
    // Nothing half-made: no page, nothing queued, nowhere to go.
    expect(rows.latest().queue).toEqual([]);
    expect(visited).toEqual([]);
    expect(links()).toEqual(["Alpha", "Beta"]);
  });

  it("returns to the sign-in message when the session ends mid-use, after signing out, and when PowerSync's token is refused", async () => {
    const { api, rows } = fakeWorld();
    // The server already ended the session: signing out still clears the device.
    api.signOut = async () => Promise.reject(new ApiError(401, "sign in first"));
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(rows.latest().state.cleared).toBe(true);
    cleanup();
    const { api: other } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(other.calls).toEqual(["signOut"]);
    cleanup();
    const third = setup();
    await screen.findByText("Studio");
    act(() => third.rows.made[0]!.signOut());
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
  });

  it("says when the device's rows can't be read, rather than showing an empty workspace as if it were real", async () => {
    const { api } = fakeWorld(ALPHA_BETA());
    const broken = fakeOpenRows(() => {
      const r = sqliteRows();
      r.pages = async () => Promise.reject(new Error("SQLITE_CORRUPT"));
      return r;
    });
    render(<Workspace api={api} connect={fakeConnector().connect} rows={broken} path="/" navigate={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Can't read this device's copy of the workspace. Reload the page to try again.");
  });

  it("says why a comment couldn't be kept on the device", async () => {
    const { rows, made } = setup(undefined, { path: "/p/p_a" });
    await waitFor(() => expect(made).toHaveLength(1));
    typeInto(made[0]!.doc, "Some text");
    act(() => made[0]!.set("open", true));
    rows.latest().commentWrites.start = async () => Promise.reject(new Error("the database is closed"));
    fireEvent.click(await screen.findByRole("button", { name: "Comment" }));
    const box = await screen.findByLabelText(/^New comment/);
    fireEvent.change(box, { target: { value: "Why?" } });
    fireEvent.submit(box.closest("form")!);
    expect((await screen.findByRole("alert")).textContent).toBe("the database is closed");
  });

  it("doesn't open an editor for a page that isn't in the rows", async () => {
    const { made } = setup(undefined, { path: "/p/p_missing" });
    expect(await screen.findByText("This page isn't in the workspace. It may be in the trash.")).toBeTruthy();
    expect(made).toHaveLength(0);
  });

  it("says so, and keeps nothing, once a full sync shows the person is no longer in the workspace", async () => {
    const local = memoryLocal();
    local.stored.set(`fw1:u_1:${SCHEMA}:p_a`, EMPTY);
    const { rows } = setup(undefined, { path: "/p/p_a", local });
    await screen.findByLabelText("Page title");
    act(() => rows.latest().batch(() => {
      for (const id of ["p_a", "p_b"]) rows.latest().remove("page", id);
      rows.latest().remove("workspace_member", "m_w_1_u_1");
      rows.latest().remove("workspace", "w_1");
    }));
    act(() => rows.latest().finishSync());
    expect(await screen.findByRole("heading", { name: "No longer in Studio" })).toBeTruthy();
    await waitFor(() => expect(local.stored.size).toBe(0));
    // Often their only workspace was just deleted, so the account can go from here too.
    expect(screen.getByRole("button", { name: "Delete your account…" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("shows an empty workspace and an empty trash", async () => {
    setup([]);
    // A member's empty workspace starts with the templates (M1b PR 4), a blank page first.
    expect(await screen.findByText("No pages yet.")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Start a page" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    expect((await screen.findByRole("list", { name: "Trash" })).textContent).toContain("The trash is empty.");
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Trash" })).toBeNull());
  });

  it("before the first full sync: says it's loading, waits on a page's path, keeps every copy, and doesn't call an absent workspace a removal", async () => {
    const local = memoryLocal();
    local.stored.set(`fw1:u_1:${SCHEMA}:p_late`, EMPTY);
    const { rows, made } = setup([], { path: "/p/p_late", synced: false, local });
    expect(await screen.findByText("Opening…")).toBeTruthy();
    act(() => rows.latest().batch(() => {
      rows.latest().remove("workspace_member", "m_w_1_u_1");
      rows.latest().remove("workspace", "w_1");
    }));
    expect(await reconcile(rows.latest(), local, "u_1")).toEqual([]);
    // Wait until the screen has read the rows again, so the check below can fail.
    act(() => rows.latest().put("page", { id: "p_probe", workspace_id: "w_1", scope: "workspace", title: "Probe", icon: null, parent_id: null, sort_key: "a", trashed_at: null, created_by: "u_2" }));
    await waitFor(() => expect(links()).toEqual(["Probe"]));
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
    mirror(rows.latest(), ACCOUNT, [page({ id: "p_late", title: "Late" })]);
    act(() => rows.latest().finishSync());
    expect(((await screen.findByLabelText("Page title")) as HTMLInputElement).value).toBe("Late");
    await waitFor(() => expect(made.map((c) => c.pageId)).toEqual(["p_late"]));
    expect(local.stored.has(`fw1:u_1:${SCHEMA}:p_late`)).toBe(true);
    cleanup();
    setup([], { synced: false });
    expect(await screen.findByText("Loading pages…")).toBeTruthy();
  });

  it("doesn't call it a removal when the first full sync ends while the rows from before it are being read", async () => {
    const { rows } = setup([page({ id: "p_a", title: "Alpha" })], { synced: false });
    await screen.findByRole("link", { name: "Alpha" });
    const device = rows.latest();
    const real = device.workspaces;
    let release = () => {};
    // Read before the workspace arrived, answered after the sync ended.
    device.workspaces = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return [];
    };
    const row = (id: string, title: string) => ({ id, workspace_id: "w_1", scope: "workspace", title, icon: null, parent_id: null, sort_key: "b", trashed_at: null, created_by: "u_2" });
    act(() => device.put("page", row("p_b", "Beta")));
    const late = release;
    device.onSynced = () => () => {};
    act(() => device.finishSync());
    await act(async () => late());
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
    // A slower read that started earlier changes nothing once a later one has answered.
    act(() => device.put("page", row("p_c", "Gamma")));
    const slow = release;
    device.workspaces = real;
    act(() => device.put("page", row("p_d", "Delta")));
    await waitFor(() => expect(links()).toContain("Delta"));
    await act(async () => slow());
    expect(links()).toContain("Delta");
    expect(screen.queryByRole("heading", { name: /No longer in/ })).toBeNull();
  });

  it("shows a page just created at once, with its title editable, and opens its text only once the server has it", async () => {
    const { rows, made, visited, go } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    go(visited[0]!);
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    expect((await screen.findByText(/Saving the new page/)).getAttribute("role")).toBe("status");
    // apps/sync doesn't know the page yet, so no connection is made for its text.
    expect(made).toEqual([]);
    fireEvent.change(title, { target: { value: "Offline notes" } });
    fireEvent.blur(title);
    await waitFor(() => expect(links()).toContain("Offline notes"));
    act(() => rows.latest().deliver());
    await waitFor(() => expect(made.map((c) => c.pageId)).toEqual([pageIdOf(visited[0]!)]));
    expect(screen.queryByText(/Saving the new page/)).toBeNull();
    expect(rows.made).toHaveLength(1);
  });

  it("doesn't rename when the title is unchanged, and Escape restores it", async () => {
    const { rows } = setup(undefined, { path: "/p/p_a" });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    fireEvent.blur(title);
    fireEvent.change(title, { target: { value: "Changed" } });
    fireEvent.keyDown(title, { key: "Escape" });
    expect(title.value).toBe("Alpha");
    fireEvent.blur(title);
    // A rename that did go through would be queued, so an empty queue shows none did.
    fireEvent.change(title, { target: { value: "Changed" } });
    fireEvent.blur(title);
    await waitFor(() => expect(rows.latest().queue).toEqual([{ op: "PATCH", id: "p_a" }]));
  });

  it("keeps a title being edited when a rename arrives from elsewhere", async () => {
    const { rows } = setup(undefined, { path: "/p/p_a" });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "My edit" } });
    act(() => rows.latest().put("page", { id: "p_a", workspace_id: "w_1", scope: "workspace", title: "Theirs", icon: null, parent_id: null, sort_key: "a0000", trashed_at: null, created_by: "u_2" }));
    await waitFor(() => expect(links()[0]).toBe("Theirs"));
    expect(title.value).toBe("My edit");
  });

  it("reads page ids from paths, including encoded and malformed ones", () => {
    expect(pageIdOf("/")).toBeNull();
    expect(pageIdOf("/p/")).toBeNull();
    expect(pageIdOf("/p/p_1")).toBe("p_1");
    expect(pageIdOf(pagePath("a/b c"))).toBe("a/b c");
    expect(pageIdOf("/p/%E0%A4%A")).toBeNull();
  });

  it("shows a page's icon and an untitled page's placeholder name", async () => {
    setup([page({ id: "p_i", title: "", icon: "🗺️" })]);
    const link = await screen.findByRole("link", { name: /Untitled/ });
    expect(link.querySelector(".icon")?.textContent).toBe("🗺️");
    expect(link.textContent).toBe("🗺️Untitled");
  });

  it("ignores the first load if it finishes after unmounting, and closes rows it opened", async () => {
    const { api, rows } = fakeWorld();
    let finish = () => {};
    api.account = () => new Promise((r) => (finish = () => r(ACCOUNT)));
    const view = render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} />);
    view.unmount();
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(rows.made).toHaveLength(0);
    const failing = fakeWorld();
    let fail = () => {};
    failing.api.account = () => new Promise((_, reject) => (fail = () => reject(new ApiError(401, "x"))));
    render(<Workspace api={failing.api} connect={fakeConnector().connect} rows={failing.rows} path="/" navigate={() => {}} />).unmount();
    fail();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("heading")).toBeNull();
    // Offline, unmounted before the server's answer: no rows are opened.
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const slow = fakeWorld();
    let offline = () => {};
    slow.api.account = () => new Promise((_, reject) => (offline = () => reject(new ApiError(0, "can't reach the server"))));
    render(<Workspace api={slow.api} connect={fakeConnector().connect} rows={slow.rows} path="/" navigate={() => {}} local={local} />).unmount();
    offline();
    await new Promise((r) => setTimeout(r, 0));
    expect(slow.rows.made).toHaveLength(0);
    expect(screen.queryByText("Studio")).toBeNull();
  });

  it("reconcile does nothing without local copies", async () => {
    expect(await reconcile(sqliteRows(), undefined, "u_1")).toEqual([]);
  });
});
