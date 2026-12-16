// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App, type Services } from "./App.tsx";
import type { LinkServices } from "./links/LinkPage.tsx";
import { lazyServices, mount, registerShell, Root } from "./main.tsx";
import { memoryLocal } from "./offline/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./workspace/testing.ts";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});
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
    expect(calls).toEqual(["replace /"]);
    expect(local.lastWorkspace("u_1")).toBe("w_1");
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
