// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device, DeviceState, Storage } from "../install/device.ts";
import { memoryLocal } from "../offline/testing.ts";
import { localName, type LocalServices } from "../offline/local.ts";
import { ApiError } from "./api.ts";
import { pick } from "../ui/testing.ts";
import { sizeWords } from "./DevicePanel.tsx";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { RELOAD_MS, SCHEMA, Workspace } from "./Workspace.tsx";

/** The app on this device, in the workspace (M1b PR 1): the new-version notice, installing, and the "This device" screen. */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function fakeDevice(start: Partial<DeviceState> = {}, { installed = false, storage = { persisted: false, usage: 12_400_000 } as Storage, granted = true } = {}) {
  let state: DeviceState = { update: false, install: null, ...start };
  const listeners = new Set<() => void>();
  const set = (change: Partial<DeviceState>) =>
    act(() => {
      state = { ...state, ...change };
      for (const l of listeners) l();
    });
  const device = {
    version: "abc123",
    installed,
    state: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    install: vi.fn(async () => {}),
    dismissSteps: vi.fn(() => set({ install: null })),
    reload: vi.fn(),
    storage: vi.fn(async () => storage),
    keep: vi.fn(async () => {
      if (granted) storage = { ...storage, persisted: true };
      return granted;
    }),
  } satisfies Device;
  return { device, set, listeners };
}
async function setup({ path = "/", device = fakeDevice(), local, offline = false }: { path?: string; device?: ReturnType<typeof fakeDevice>; local?: LocalServices; offline?: boolean } = {}) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: " " })]);
  if (offline) {
    local!.remember({ user: { id: "u_1", name: "Ada" } });
    api.account = () => Promise.reject(new ApiError(0, "can't reach the server"));
  }
  const visited: string[] = [];
  const view = render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path={path} navigate={(p) => visited.push(p)} device={device.device} {...(local === undefined ? {} : { local })} />);
  await screen.findByRole("link", { name: "Alpha" });
  return { ...device, api, rows: rows.latest(), visited, unmount: view.unmount };
}
const panel = () => within(screen.getByRole("region", { name: "This device" }));
const notice = () => screen.queryByText("A new version is ready.")?.parentElement?.textContent?.replace(/Reload$/, "") ?? null;

describe("positive", () => {
  it("signs out from its own section of This device", async () => {
    const { api } = await setup({ path: "/device" });
    fireEvent.click(within(await screen.findByRole("region", { name: "Signing out" })).getByRole("button", { name: "Sign out" }));
    await screen.findByRole("heading", { name: "Sign in" });
    expect(api.calls).toContain("signOut");
  });

  it("deletes the account from the device screen, then clears the device and signs out (M7 PR 4)", async () => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/device" navigate={() => {}} device={fakeDevice().device} />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account" }));
    await waitFor(() => expect(api.calls).toEqual(expect.arrayContaining(["delete account", "signOut"])));
    expect(await screen.findByLabelText(/email/i)).toBeTruthy();
  });

  it("ends on the sign-in screen after deleting the account even when signing out and clearing the device fail", async () => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/device" navigate={() => {}} device={fakeDevice().device} />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete your account…" }));
    await screen.findByRole("button", { name: "Delete your account" });
    // The session went with the account, so signing out is refused; and the device's rows won't clear.
    api.signOut = () => Promise.reject(new ApiError(400, "no session"));
    rows.latest().clear = () => Promise.reject(new Error("database closed"));
    fireEvent.click(screen.getByRole("button", { name: "Delete your account" }));
    expect(await screen.findByLabelText(/email/i)).toBeTruthy();
    expect(api.calls).toContain("delete account");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a new version is ready, with what is waiting, and reloads only when asked", async () => {
    const s = await setup();
    expect(notice()).toBeNull();
    // There before there is news, so that the news is read out.
    const said = () => screen.getAllByRole("status").find((el) => el.parentElement!.contains(screen.queryByRole("button", { name: "Reload" })) || el.parentElement!.className === "visually-hidden")!;
    const before = said();
    expect(before.textContent).toBe("");
    s.set({ update: true });
    expect(said()).toBe(before);
    expect(notice()).toBe("A new version is ready.");
    expect(said().textContent).toBe("A new version is ready.");
    await act(() => s.rows.writes.rename("p_a", "Alpha 2"));
    await waitFor(() => expect(notice()).toBe("A new version is ready.1 change is waiting to be sent; it stays on this device and will be sent after."));
    await act(() => s.rows.writes.rename("p_a", "Alpha 3"));
    await waitFor(() => expect(notice()).toContain("2 changes are waiting to be sent; they stay"));
    // Read out once: the count isn't part of what is announced.
    expect(said().textContent).toBe("A new version is ready.");
    expect(s.device.reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(s.device.reload).toHaveBeenCalledTimes(1));
  });

  it("offers to install in the sidebar and on the device's screen, where the browser does", async () => {
    const s = await setup({ path: "/device", device: fakeDevice({ install: "button" }) });
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    fireEvent.click(panel().getByRole("button", { name: "Install the app" }));
    expect(s.device.install).toHaveBeenCalledTimes(2);
    s.set({ install: null });
    expect(screen.queryByRole("button", { name: /Install/ })).toBeNull();
    expect(panel().getByText("You're using the workspace in a browser.")).toBeTruthy();
  });

  it("shows an iPhone how, until it's dismissed", async () => {
    const s = await setup({ device: fakeDevice({ install: "steps" }) });
    expect(screen.getByRole("note", { name: "Add to your Home Screen" }).textContent).toMatch(/tap Share, then Add to Home Screen.*may have to sign in there again/);
    fireEvent.click(screen.getByRole("button", { name: "Don't show this again" }));
    expect(s.device.dismissSteps).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("note", { name: "Add to your Home Screen" })).toBeNull();
  });

  it("lists what is waiting, page text included, and how much is kept", async () => {
    const local = memoryLocal();
    const s = await setup({ path: "/device", local });
    await waitFor(() => expect(panel().getByText(/every change you made here has reached the server/)).toBeTruthy());
    local.markUnsent(localName("u_1", SCHEMA, "p_a"), true);
    local.markUnsent(localName("u_1", SCHEMA, "p_b"), true);
    local.markUnsent(localName("u_2", SCHEMA, "p_x"), true);
    await act(() => s.rows.favoriteWrites.add("u_1", "w_1", "p_a"));
    await waitFor(() => expect(panel().getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Text written on “Alpha”. It's sent while the page is open.", "Text written on a page. It's sent while the page is open.", "Adding “Alpha” to Favorites"]));
    expect(panel().getByText("About 12 MB is kept here.")).toBeTruthy();
    expect(panel().getByText("Version abc123")).toBeTruthy();
    act(() => s.rows.deliver());
    await waitFor(() => expect(panel().getAllByRole("listitem")).toHaveLength(2));
    local.markUnsent(localName("u_1", SCHEMA, "p_a"), false);
    local.markUnsent(localName("u_1", SCHEMA, "p_b"), false);
    // No change to the rows says the text was sent; the screen looks again by itself.
    await waitFor(() => expect(panel().getByText(/every change you made here/)).toBeTruthy(), { timeout: 5_000 });
  });

  it("asks the browser to keep what's here, and opens from the sidebar", async () => {
    const s = await setup({ path: "/device" });
    expect(s.device.keep).not.toHaveBeenCalled();
    fireEvent.click(await panel().findByRole("button", { name: "Ask the browser to keep it" }));
    expect(await panel().findByText("The browser will keep it until you remove it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "This device" }));
    expect(s.visited).toEqual(["/device"]);
  });

  it("asks by itself in the installed app, once someone is signed in", async () => {
    const s = await setup({ path: "/device", device: fakeDevice({}, { installed: true }) });
    await waitFor(() => expect(s.device.keep).toHaveBeenCalledTimes(1));
    expect(panel().getByText("You're using the installed app.")).toBeTruthy();
  });
});

describe("negative", () => {
  it("says so when the browser won't keep it", async () => {
    await setup({ path: "/device", device: fakeDevice({}, { granted: false }) });
    fireEvent.click(await panel().findByRole("button", { name: "Ask the browser to keep it" }));
    expect((await panel().findByRole("status")).textContent).toContain("didn't agree");
    expect(panel().getByRole("button", { name: "Ask the browser to keep it" })).toBeTruthy();
  });

  it("doesn't offer what a browser without storage calls can't do", async () => {
    await setup({ path: "/device", device: fakeDevice({}, { storage: { persisted: null, usage: null } }) });
    expect(await panel().findByText("This browser doesn't say how much is kept.")).toBeTruthy();
    expect(panel().queryByRole("button", { name: /Ask the browser/ })).toBeNull();
  });

  it("shows none of it where there is no device service", async () => {
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/device" navigate={() => {}} />);
    await screen.findByRole("link", { name: "Alpha" });
    expect(screen.queryByRole("link", { name: "This device" })).toBeNull();
    expect(screen.queryByRole("region", { name: "This device" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("counts the changes past the ones it lists, and says they wait for a connection offline", async () => {
    const s = await setup({ path: "/device", local: memoryLocal(), offline: true });
    for (let i = 0; i < 23; i++) await act(() => s.rows.writes.rename("p_a", `Name ${i}`));
    await waitFor(() => expect(panel().getAllByRole("listitem").at(-1)!.textContent).toBe("and 3 more"));
    expect(panel().getAllByRole("listitem")).toHaveLength(21);
    expect(panel().getByText(/sent once there is a connection/)).toBeTruthy();
  });

  it("reloads even when the device's rows can't be read", async () => {
    const s = await setup({ device: fakeDevice({ update: true }) });
    s.rows.unsent = () => Promise.reject(new Error("closed"));
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(s.device.reload).toHaveBeenCalledTimes(1));
  });

  it("reloads after a moment even while the rows are busy, and says it is", async () => {
    const s = await setup({ device: fakeDevice({ update: true }) });
    s.rows.unsent = () => new Promise(() => {});
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect((screen.getByRole("button", { name: "Reloading…" }) as HTMLButtonElement).disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(RELOAD_MS - 1);
    expect(s.device.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.device.reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("leaves room under the New workspace dialog for a phone's notice, and none where there is no notice", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ media: query, matches: query === "(max-width: 720px)", addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], { ...ACCOUNT, features: ["workspaces"] });
    const { device, set } = fakeDevice();
    render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} device={device} />);
    await screen.findByRole("link", { name: "Alpha", hidden: true });
    await pick("New workspace…");
    const room = () => screen.getByRole("dialog", { name: "New workspace" }).closest(".notice-up") !== null;
    expect(room()).toBe(false);
    set({ update: true });
    expect([room(), notice() !== null]).toEqual([true, true]);
    await act(async () => rows.latest().remove("workspace_member", "m_w_1_u_1"));
    await screen.findByRole("heading", { name: "No longer in Studio" });
    expect([room(), notice() !== null]).toEqual([false, false]);
  });

  it("draws nothing again when it looks at what is waiting and finds the same", async () => {
    let draws = 0;
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const { device } = fakeDevice({ update: true });
    render(
      <Profiler id="w" onRender={() => draws++}>
        <Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/" navigate={() => {}} device={device} />
      </Profiler>,
    );
    await screen.findByRole("link", { name: "Alpha" });
    await act(() => rows.latest().writes.rename("p_a", "Alpha 2"));
    await waitFor(() => expect(notice()).toContain("1 change"));
    await act(() => new Promise((done) => setTimeout(done, 100)));
    const looked = vi.spyOn(rows.latest(), "waiting");
    draws = 0;
    await waitFor(() => expect(looked).toHaveBeenCalled(), { timeout: 5_000 });
    await act(() => new Promise((done) => setTimeout(done, 100)));
    expect(draws).toBe(0);
  });

  it("words sizes at their bounds, and stops listening when the workspace closes", async () => {
    expect([0, 999_999, 1_000_000, 999_400_000, 1_000_000_000, 2_460_000_000].map(sizeWords)).toEqual(["Less than 1 MB", "Less than 1 MB", "About 1 MB", "About 999 MB", "About 1.0 GB", "About 2.5 GB"]);
    const s = await setup();
    expect(s.listeners.size).toBe(1);
    s.unmount();
    expect(s.listeners.size).toBe(0);
  });
});
