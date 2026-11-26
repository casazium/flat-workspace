// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api.ts";
import { fakeApi, fakeConnector, page } from "./testing.ts";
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

describe("negative", () => {
  it("asks for an invite link when there is no session", async () => {
    render(<Workspace api={fakeApi([], null)} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    expect((await screen.findByRole("heading")).textContent).toBe("Sign in with your invite link");
  });

  it("says when the workspace can't load, and when an action fails", async () => {
    const broken = fakeApi();
    broken.me = async () => Promise.reject(new ApiError(0, "can't reach the server"));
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
    expect((await screen.findByRole("heading")).textContent).toBe("Sign in with your invite link");
    cleanup();
    const { api: other } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("heading")).textContent).toBe("Sign in with your invite link");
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
    api.me = () => new Promise((r) => (finish = () => r({ user: { id: "u", name: "A" }, workspace: { id: "w", name: "W" } })));
    const view = render(<Workspace api={api} connect={fakeConnector().connect} path="/" navigate={() => {}} />);
    view.unmount();
    finish();
    await new Promise((r) => setTimeout(r, 0));
    const failing = fakeApi();
    let fail = () => {};
    failing.me = () => new Promise((_, reject) => (fail = () => reject(new ApiError(401, "x"))));
    render(<Workspace api={failing} connect={fakeConnector().connect} path="/" navigate={() => {}} />).unmount();
    fail();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("heading")).toBeNull();
  });
});
