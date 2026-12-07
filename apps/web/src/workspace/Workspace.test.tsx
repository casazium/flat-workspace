// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api.ts";
import { memoryLocal } from "../offline/testing.ts";
import { ACCOUNT, fakeApi, fakeConnector, page } from "./testing.ts";
import { pageIdOf, pagePath, Workspace } from "./Workspace.tsx";

afterEach(cleanup);

function setup(pages = [page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: "Beta" })], path = "/") {
  const api = fakeApi(pages);
  const { connect, made } = fakeConnector();
  const visited: string[] = [];
  let current = path;
  const view = render(<Workspace api={api} connect={connect} path={current} navigate={(p) => visited.push(p)} />);
  const go = (p: string) => {
    current = p;
    view.rerender(<Workspace api={api} connect={connect} path={current} navigate={(q) => visited.push(q)} />);
  };
  return { api, made, visited, go };
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });

describe("positive", () => {
  it("lists the workspace's pages and who is signed in", async () => {
    setup();
    await screen.findByText("Studio");
    expect(within(sidebar()).getByText("Ada")).toBeTruthy();
    expect(within(sidebar()).getAllByRole("link").map((a) => a.textContent)).toEqual(["Alpha", "Beta"]);
    expect(screen.getByText("Pick a page, or create a new one.")).toBeTruthy();
  });

  it("opens a page from its path: title, editor connection and saved state", async () => {
    const { made } = setup(undefined, "/p/p_b");
    expect(((await screen.findByLabelText("Page title")) as HTMLInputElement).value).toBe("Beta");
    expect(made.map((c) => c.pageId)).toEqual(["p_b"]);
    expect(within(sidebar()).getByRole("link", { name: "Beta" }).getAttribute("aria-current")).toBe("page");
    act(() => made[0]!.set("open", true));
    expect(screen.getByRole("status").textContent).toBe("Saved");
  });

  it("creates a page, and a page inside another, and goes to it", async () => {
    const { api, visited } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "New page inside Alpha" }));
    await waitFor(() => expect(visited).toHaveLength(2));
    expect(api.calls).toEqual(["create top", "create p_a"]);
    expect(visited.every((v) => v.startsWith("/p/"))).toBe(true);
    await waitFor(() => expect(within(sidebar()).getAllByRole("link")).toHaveLength(4));
  });

  it("renames a page on Enter, moves it to the trash, and restores it", async () => {
    const { api, visited, go } = setup(undefined, "/p/p_a");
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
    fireEvent.click(within(trash).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(within(sidebar()).queryByRole("link", { name: "Alpha plan" })).not.toBeNull());
    expect(api.calls).toEqual(["update p_a Alpha plan", "trash p_a", "restore p_a"]);
  });

  it("follows sidebar links through navigate, without a full page load", async () => {
    const { visited } = setup();
    fireEvent.click(await screen.findByRole("link", { name: "Beta" }));
    expect(visited).toEqual(["/p/p_b"]);
  });
});

describe("positive, links", () => {
  it("loads members and page titles for mentions, and opens a linked page through navigate", async () => {
    const pages = [page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: "Beta" })];
    const api = fakeApi(pages);
    const { connect, made } = fakeConnector();
    const visited: string[] = [];
    render(<Workspace api={api} connect={connect} path="/p/p_a" navigate={(p) => visited.push(p)} />);
    await screen.findByLabelText("Page title");
    const doc = made[0]!.doc;
    const { jsonToYDoc } = await import("@workspace/editor");
    const Y = await import("yjs");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "pageLink", attrs: { id: "b_l", pageId: "p_b" } }, { type: "paragraph", attrs: { id: "b_m" }, content: [{ type: "mention", attrs: { kind: "user", targetId: "u_1" } }] }] })));
    act(() => made[0]!.set("open", true));
    await waitFor(() => expect(document.querySelector('[data-type="mention"]')!.textContent).toBe("@Ada"));
    const link = document.querySelector<HTMLAnchorElement>('[data-type="page-link"] a')!;
    expect(link.textContent).toContain("Beta");
    link.click();
    expect(visited).toEqual(["/p/p_b"]);
  });

  it("keeps working when the member list can't load", async () => {
    const api = fakeApi([page({ id: "p_a", title: "Alpha" })]);
    api.members = async () => Promise.reject(new ApiError(500, "internal error"));
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("positive, local copies", () => {
  it("drops copies from other schemas on open, names each page's copy by user, and deletes the user's copies on sign-out", async () => {
    const local = memoryLocal();
    local.stored.set("fw1:u_1:oldschema:p_a", new Uint8Array());
    const api = fakeApi([page({ id: "p_a", title: "Alpha" })]);
    render(<Workspace api={api} connect={fakeConnector().connect} path="/p/p_a" navigate={() => {}} local={local} />);
    await screen.findByLabelText("Page title");
    await waitFor(() => expect(local.stored.has("fw1:u_1:oldschema:p_a")).toBe(false));
    await waitFor(() => expect(local.log.some((l) => /^open fw1:u_1:[0-9a-z]+:p_a$/.test(l))).toBe(true));
    local.stored.set("fw1:u_2:s:p_a", new Uint8Array());
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect([...local.stored.keys()]).toEqual(["fw1:u_2:s:p_a"]);
  });
});

describe("positive, offline", () => {
  it("opens from the saved snapshot when the server can't be reached, and says so", async () => {
    const local = memoryLocal();
    const online = fakeApi([page({ id: "p_a", title: "Alpha" })]);
    const first = render(<Workspace api={online} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    await screen.findByText("Alpha");
    await waitFor(() => expect(local.recall()?.pages.map((p) => p.title)).toEqual(["Alpha"]));
    first.unmount();
    const offline = fakeApi();
    offline.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    render(<Workspace api={offline} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toBe("Offline: showing the pages saved on this device.");
    // Requests made once the network is back name the workspace that opened.
    expect(offline.workspace()).toBe("w_1");
  });

  it("forgets the snapshot when the server says the session has ended", async () => {
    const local = memoryLocal();
    local.remember({ me: { user: { id: "u_1", name: "Ada" }, workspace: { id: "w", name: "W" } }, pages: [] });
    render(<Workspace api={fakeApi([], null)} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    await screen.findByRole("heading", { name: "Sign in" });
    expect(local.recall()).toBeNull();
  });

  it("still fails plainly offline with nothing saved, or on a server error", async () => {
    const local = memoryLocal();
    const offline = fakeApi();
    offline.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    const view = render(<Workspace api={offline} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("can't reach the server")).toBeTruthy();
    view.unmount();
    local.remember({ me: { user: { id: "u_1", name: "Ada" }, workspace: { id: "w", name: "W" } }, pages: [] });
    const broken = fakeApi();
    broken.account = async () => Promise.reject(new ApiError(500, "internal error"));
    render(<Workspace api={broken} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("internal error")).toBeTruthy();
  });
});

describe("positive, accounts", () => {
  it("signs in with an emailed code from the signed-out view, then opens the workspace", async () => {
    const api = fakeApi([page({ id: "p_a", title: "Alpha" })], null);
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    fireEvent.change(await screen.findByLabelText("Sign-in code"), { target: { value: "1234 5678" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("link", { name: "Alpha" })).toBeTruthy();
    expect(api.calls).toEqual(["code ada@example.test", "sign in ada@example.test 12345678"]);
    expect(api.workspace()).toBe("w_1");
  });

  it("opens the workspace this device opened last, and remembers the one it opens", async () => {
    const two = { ...ACCOUNT, workspaces: [...ACCOUNT.workspaces, { id: "w_2", name: "Lab", role: "admin" as const }] };
    const local = memoryLocal();
    local.rememberWorkspace("w_2");
    const api = fakeApi([], two);
    const view = render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("Lab")).toBeTruthy();
    expect(api.workspace()).toBe("w_2");
    view.unmount();
    const first = memoryLocal();
    render(<Workspace api={fakeApi([], two)} connect={fakeConnector().connect} path="/" navigate={() => {}} local={first} />);
    expect(await screen.findByText("Studio")).toBeTruthy();
    expect(first.lastWorkspace()).toBe("w_1");
  });
});

describe("negative", () => {
  it("asks for an email address when there is no session, and checks it before asking for a code", async () => {
    const api = fakeApi([], null);
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    expect((await screen.findByRole("heading")).textContent).toBe("Sign in");
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "not an address" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter your email address.");
    expect(api.calls).toEqual([]);
  });

  it("explains an account that is in no workspace, and lets it sign out", async () => {
    const api = fakeApi([], { ...ACCOUNT, workspaces: [] });
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    expect((await screen.findByRole("heading")).textContent).toBe("No workspace yet");
    expect(screen.getByText("ada@example.test")).toBeTruthy();
    expect(api.workspace()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(api.calls).toEqual(["signOut"]);
  });

  it("shows a sign-out that fails from the no-workspace view, and stays there", async () => {
    const api = fakeApi([], { ...ACCOUNT, workspaces: [] });
    api.signOut = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toBe("can't reach the server");
    expect(screen.getByRole("heading").textContent).toBe("No workspace yet");
  });

  it("doesn't reopen a remembered workspace the account has left", async () => {
    const local = memoryLocal();
    local.rememberWorkspace("w_gone");
    const api = fakeApi([], ACCOUNT);
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} local={local} />);
    expect(await screen.findByText("Studio")).toBeTruthy();
    expect(api.workspace()).toBe("w_1");
    expect(local.lastWorkspace()).toBe("w_1");
  });

  it("says when the workspace can't load, and when an action fails", async () => {
    const broken = fakeApi();
    broken.account = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    const view = render(<Workspace api={broken} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    expect((await screen.findByText("can't reach the server")).className).toBe("problem");
    view.unmount();
    const api = fakeApi();
    api.createPage = async () => Promise.reject(new ApiError(500, "internal error"));
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    expect((await screen.findByRole("alert")).textContent).toBe("internal error");
  });

  it("returns to the sign-in message when the session ends mid-use, and after signing out", async () => {
    const api = fakeApi();
    api.createPage = async () => Promise.reject(new ApiError(401, "sign in first"));
    render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    expect((await screen.findByRole("heading")).textContent).toBe("Sign in");
    cleanup();
    const { api: other } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("heading")).textContent).toBe("Sign in");
    expect(other.calls).toEqual(["signOut"]);
  });

  it("doesn't open an editor for a page that isn't in the list", async () => {
    const { made } = setup(undefined, "/p/p_missing");
    expect(await screen.findByText("This page isn't in the workspace. It may be in the trash.")).toBeTruthy();
    expect(made).toHaveLength(0);
  });
});

describe("edge cases", () => {
  it("shows an empty workspace and an empty trash", async () => {
    setup([]);
    expect(await screen.findByText("No pages yet. Create one to start writing.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    expect((await screen.findByRole("list", { name: "Trash" })).textContent).toContain("The trash is empty.");
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Trash" })).toBeNull());
  });

  it("doesn't rename when the title is unchanged, and Escape restores it", async () => {
    const { api } = setup(undefined, "/p/p_a");
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    fireEvent.blur(title);
    fireEvent.change(title, { target: { value: "Changed" } });
    fireEvent.keyDown(title, { key: "Escape" });
    expect(title.value).toBe("Alpha");
    fireEvent.blur(title);
    expect(api.calls).toEqual([]);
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

  it("ignores the first load if it finishes after unmounting", async () => {
    const api = fakeApi();
    let finish = () => {};
    api.account = () => new Promise((r) => (finish = () => r(ACCOUNT)));
    const view = render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    view.unmount();
    finish();
    await new Promise((r) => setTimeout(r, 0));
    const failing = fakeApi();
    let fail = () => {};
    failing.account = () => new Promise((_, reject) => (fail = () => reject(new ApiError(401, "x"))));
    render(<Workspace api={failing} connect={fakeConnector().connect} path="/" navigate={() => {}} />).unmount();
    fail();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("heading")).toBeNull();
  });
});
