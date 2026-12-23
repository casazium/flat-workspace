// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, type Services } from "./App.tsx";
import type { LinkServices } from "./links/LinkPage.tsx";
import { lazyServices, mount, registerShell, Root } from "./main.tsx";
import { memoryLocal } from "./offline/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./workspace/testing.ts";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});
/** The app at `path`, and how the window was scrolled as it moved: `go` follows links as the app's own do. */
function scrolling(path: string, hash = "") {
  const scrolled: unknown[][] = [];
  vi.spyOn(window, "scrollTo").mockImplementation(((...to: unknown[]) => void scrolled.push(to)) as typeof window.scrollTo);
  const where = { pathname: path, search: "", hash } as { pathname: string; search: string; hash: string };
  const to = (_: unknown, __: string, url: string) => {
    const next = new URL(url, "http://localhost");
    [where.pathname, where.search, where.hash] = [next.pathname, next.search, next.hash];
  };
  const h = { pushState: to, replaceState: to } as unknown as History;
  return { scrolled, where, h };
}
const services = (): (() => Services) => {
  const { api, rows } = fakeWorld([page({ id: "p_1", title: "One" })]);
  return () => ({ api, connect: fakeConnector().connect, rows });
};

describe("positive", () => {
  it("routes / to the workspace, /invite to the invite page and /pricing to the calculator", async () => {
    const s = services();
    const view = render(<App path="/" search="" services={s} />);
    expect(await screen.findByText("Studio")).toBeTruthy();
    view.rerender(<App path="/invite" search="" hash="#SECRET" services={s} />);
    expect((await screen.findByRole("heading")).textContent).toBe("Join Studio");
    // The members screen is the workspace's too (M2 PR 11a); this account is a member, so it says who manages members.
    view.rerender(<App path="/members" search="" services={s} />);
    expect(await screen.findByText("Only the workspace's owners and admins manage its members.")).toBeTruthy();
    // So is the workspace's list of links (M2 PR 12d).
    view.rerender(<App path="/links" search="" services={s} />);
    expect(await screen.findByText(/Only the workspace's owners and admins manage its links/)).toBeTruthy();
    // And the plan screen (M7 PR 1).
    view.rerender(<App path="/plan" search="" services={s} />);
    expect(await screen.findByText("Only the workspace's owners and admins see its plan.")).toBeTruthy();
    // And the inbox, and a page's address with the place to open it at (M5 PR 2).
    view.rerender(<App path="/inbox" search="" services={s} />);
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeTruthy();
    view.rerender(<App path="/pricing" search="" />);
    expect(screen.getAllByRole("heading")[0]!.textContent).toBeTruthy();
    expect(screen.queryByText("Studio")).toBeNull();
  });

  it.each([
    ["/pricing", "Pricing"],
    ["/terms", "Beta terms"],
    ["/privacy", "Privacy notice"],
    ["/invite", "Invite"],
    ["/oauth/authorize", "Connect an app"],
    ["/trash", "Trash"],
    ["/nowhere", "Page not found"],
  ])("names %s in the browser's tab (decision 0131)", async (path, name) => {
    render(<App path={path} search="" services={services()} />);
    await waitFor(() => expect(document.title).toBe(`${name} · Decklepad`));
  });

  it("opens the workspace an email's link names (M5 PR 3)", async () => {
    const two = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "member" as const }, { id: "w_2", name: "Lab", role: "member" as const }] };
    const { api, rows } = fakeWorld([page({ id: "p_1", title: "One" })], two);
    render(<App path="/inbox" search="?w=w_2" services={() => ({ api, connect: fakeConnector().connect, rows })} />);
    await screen.findByRole("heading", { name: "Inbox" });
    expect(api.workspace()).toBe("w_2");
  });

  it("says on the members screen how connecting Slack went, and nothing for an outcome it doesn't know (M5 PR 5)", async () => {
    const owner = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "owner" as const }] };
    const open = (search: string) => {
      const { api, rows } = fakeWorld([page({ id: "p_1", title: "One" })], owner);
      api.slack = async () => ({ available: true, connection: null });
      return render(<App path="/members" search={search} services={() => ({ api, connect: fakeConnector().connect, rows })} />);
    };
    open("?w=w_1&slack=declined");
    expect((await screen.findByText(/turned down/)).getAttribute("role")).toBe("status");
    cleanup();
    open("?slack=owned");
    await screen.findByRole("button", { name: "Connect Slack" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("navigates in place: a sidebar link pushes the path and shows the page", async () => {
    const pushed: string[] = [];
    const where = { pathname: "/", search: "", hash: "" } as Location;
    const h = { pushState: (_: unknown, __: string, path: string) => (pushed.push(path), ((where as { pathname: string }).pathname = path)) } as unknown as History;
    render(<Root where={where} history={h} services={services()} />);
    fireEvent.click(await screen.findByRole("link", { name: "One" }));
    expect(pushed).toEqual(["/p/p_1"]);
    expect(((await screen.findByLabelText("Page title")) as HTMLInputElement).value).toBe("One");
  });

  it("opens a page and a screen at the top, wherever the last one was scrolled to (decision 0123)", async () => {
    const { scrolled, where, h } = scrolling("/");
    render(<Root where={where as Location} history={h} services={services()} />);
    fireEvent.click(await screen.findByRole("link", { name: "One" }));
    await screen.findByLabelText("Page title");
    expect(scrolled).toEqual([[0, 0]]);
    fireEvent.click(screen.getByRole("link", { name: "Inbox" }));
    await screen.findByRole("heading", { name: "Inbox" });
    expect(scrolled).toEqual([[0, 0], [0, 0]]);
    // Pressed again on its own screen, which may be scrolled down: back to its top.
    fireEvent.click(screen.getByRole("link", { name: "Inbox" }));
    expect(scrolled).toHaveLength(3);
  });
});

/** A read-only link's services (M2 PR 12c), recording what is asked and whether any were made. */
function linkServices() {
  const asked: string[] = [];
  let made = 0;
  const links = (): LinkServices => {
    made++;
    return {
      open: async (token) => (asked.push(token), { syncToken: "s", pageId: "p_1", title: "Shared", expiresAt: new Date(Date.now() + 900_000).toISOString() }),
      connector: () => ({ connect: fakeConnector().connect, destroy: () => {} }),
    };
  };
  return { asked, links, made: () => made };
}
const TOKEN = "Q".repeat(43);

describe("positive (links)", () => {
  it("routes /s/<token> to the link's page, without touching the workspace's services", async () => {
    let workspace = 0;
    const s = services();
    const l = linkServices();
    render(<App path={`/s/${TOKEN}`} search="" services={() => (workspace++, s())} links={l.links} />);
    expect(await screen.findByRole("heading", { name: "Shared" })).toBeTruthy();
    expect(l.asked).toEqual([TOKEN]);
    expect(workspace).toBe(0);
  });
});

describe("negative (links)", () => {
  it("shows not found for a link path with no token, a malformed one, or no link services", () => {
    const l = linkServices();
    for (const path of ["/s/", `/s/${TOKEN.slice(1)}`, "/s/a/b"]) {
      const view = render(<App path={path} search="" links={l.links} />);
      expect(screen.getByRole("heading").textContent).toBe("Page not found");
      view.unmount();
    }
    render(<App path={`/s/${TOKEN}`} search="" />);
    expect(screen.getByRole("heading").textContent).toBe("Page not found");
    expect(l.made()).toBe(0);
  });

  it("never registers the offline shell on a link's page", () => {
    const nav = { serviceWorker: { register: async () => undefined } } as unknown as Navigator;
    expect(registerShell(nav, true, `/s/${TOKEN}`)).toBe(false);
    expect(registerShell(nav, true, "/p/p_1")).toBe(true);
  });
});

describe("negative", () => {
  it("shows not found for unknown paths, and for workspace paths without services", () => {
    render(<App path="/nope" search="" />);
    expect(screen.getByRole("heading").textContent).toBe("Page not found");
    cleanup();
    render(<App path="/members/x" search="" services={services()} />);
    expect(screen.getByRole("heading").textContent).toBe("Page not found");
    cleanup();
    render(<App path="/links/x" search="" services={services()} />);
    expect(screen.getByRole("heading").textContent).toBe("Page not found");
    cleanup();
    render(<App path="/" search="" />);
    expect(screen.getByRole("link", { name: "Go to the workspace" }).getAttribute("href")).toBe("/");
  });

  it("refuses to mount without a #root element", () => {
    expect(() => mount(document, { pathname: "/", search: "", hash: "" } as Location)).toThrow("no #root");
  });
});

describe("edge cases", () => {
  it("makes services once, on first use only", () => {
    let made = 0;
    const s = lazyServices(() => (made++, services()()));
    expect(made).toBe(0);
    s();
    s();
    expect(made).toBe(1);
  });

  it("re-renders on back and forward, and mounts into #root", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const where = { pathname: "/pricing", search: "", hash: "" } as Location;
    const root = mount(document, where, history, services());
    await act(async () => {});
    expect(document.querySelector("#root")!.textContent).not.toContain("Studio");
    (where as { pathname: string }).pathname = "/";
    await act(async () => void dispatchEvent(new PopStateEvent("popstate")));
    expect(await screen.findByText("Studio")).toBeTruthy();
    act(() => root.unmount());
  });

  it("replaces the invite's entry in history after joining, so the secret isn't kept, and opens the workspace joined", async () => {
    const calls: string[] = [];
    const where = { pathname: "/invite", search: "", hash: "#SECRET" } as Location;
    const h = {
      pushState: (_: unknown, __: string, path: string) => calls.push(`push ${path}`),
      replaceState: (_: unknown, __: string, path: string) => (calls.push(`replace ${path}`), ((where as { pathname: string }).pathname = path)),
    } as unknown as History;
    const local = memoryLocal();
    const { api, rows } = fakeWorld([page({ id: "p_1", title: "One" })]);
    render(<Root where={where} history={h} services={() => ({ api, connect: fakeConnector().connect, rows, local })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Join" }));
    expect(await screen.findByRole("link", { name: "One" })).toBeTruthy();
    // Then the workspace's first page takes the bare address's place (decision 0124).
    await waitFor(() => expect(calls).toEqual(["replace /", "replace /p/p_1"]));
    expect(local.lastWorkspace("u_1")).toBe("w_1");
  });

  it("scrolls nothing on back and forward, which the browser restores, or when an invite's address is replaced", async () => {
    const { scrolled, where, h } = scrolling("/invite", "#SECRET");
    render(<Root where={where as Location} history={h} services={services()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Join" }));
    await screen.findByRole("link", { name: "One" });
    where.pathname = "/inbox";
    await act(async () => void dispatchEvent(new PopStateEvent("popstate")));
    await screen.findByRole("heading", { name: "Inbox" });
    expect(scrolled).toEqual([]);
  });

  it("starts another page at its top even for a place on it, and leaves a place on the open page to the page", () => {
    const { scrolled, where, h } = scrolling("/p/p_2");
    let navigate: (path: string) => void = () => {};
    const s = services();
    const connect = fakeConnector().connect;
    const { api, rows } = s();
    // The app's own way of moving, caught as a notification's link would call it.
    const Probe = () => {
      const root = Root({ where: where as Location, history: h, services: () => ({ api, connect, rows }) });
      navigate = root.props.navigate;
      return null;
    };
    render(<Probe />);
    act(() => navigate("/p/p_1#b-1"));
    expect(scrolled).toEqual([[0, 0]]);
    act(() => navigate("/p/p_1#b-2"));
    expect(scrolled).toHaveLength(1);
    expect(where.hash).toBe("#b-2");
  });

  it("registers the offline shell only in a built app with service workers", async () => {
    const registered: string[] = [];
    const nav = { serviceWorker: { register: async (url: string) => void registered.push(url) } } as unknown as Navigator;
    expect(registerShell(nav, false)).toBe(false);
    expect(registerShell({} as Navigator, true)).toBe(false);
    expect(registerShell(undefined, true)).toBe(false);
    expect(registerShell(nav, true)).toBe(true);
    const failing = { serviceWorker: { register: async () => Promise.reject(new Error("blocked")) } } as unknown as Navigator;
    expect(registerShell(failing, true)).toBe(true);
    await Promise.resolve();
    expect(registered).toEqual(["/sw.js"]);
  });

  it("routes /oauth/authorize to the consent screen, with the request's query (M6 PR 4a)", async () => {
    render(<App path="/oauth/authorize" search="?client_id=cli_abcdefghijklmnop&response_type=code" services={services()} />);
    expect(await screen.findByRole("heading", { name: "Can't connect this app" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("This app isn't one we can send you back to.");
  });

  it("strips the # from an invite link and handles a link without one", () => {
    const s = services();
    render(<App path="/invite" search="" services={s} />);
    expect(screen.getByRole("heading").textContent).toBe("Invite link incomplete");
  });
});
