// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryLocal } from "../offline/testing.ts";
import { ApiError, type Account } from "./api.ts";
import { CantOpen, OPEN_RETRY_MS, type OpenFailure } from "./CantOpen.tsx";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * What's shown when the workspace can't open (decision 0197): why, a button to try again, and tries of its own where
 * waiting can help. On its own first, then in the workspace.
 */

const OFFLINE: OpenFailure = { status: 0, message: "can't reach the server" };
let hidden = false;
beforeEach(() => {
  hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const online = () => act(() => void dispatchEvent(new Event("online")));
const look = (away: boolean) => {
  hidden = away;
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
};
const press = () => fireEvent.click(screen.getByRole("button", { name: "Try again" }));
const heading = () => screen.getByRole("heading").textContent;
const said = () => screen.getByRole("status").textContent;

function alone(failure: OpenFailure) {
  const again = vi.fn();
  const drawn = render(<CantOpen failure={failure} again={again} />);
  return { again, fails: (next: OpenFailure) => drawn.rerender(<CantOpen failure={next} again={again} />) };
}

/** The workspace over a server whose answers a test sets: an account, or the error it fails with. */
function app(first: Account | Error, local = memoryLocal(), account: Account | null = ACCOUNT) {
  const world = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  let answer: Account | Error | Promise<Account> = first;
  let asked = 0;
  world.api.account = async () => {
    asked++;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path="/" navigate={() => {}} local={local} />);
  return { ...world, asked: () => asked, answers: (next: typeof answer) => (answer = next) };
}
const unreachable = () => new ApiError(0, "can't reach the server");

describe("positive", () => {
  it("says it can't connect, that nothing is saved here, and that it will open by itself", () => {
    alone(OFFLINE);
    expect(heading()).toBe("Can't connect");
    expect(document.title).toContain("Can't connect");
    expect(screen.getByRole("main").textContent).toContain("no pages are saved on this device to show without it. Check your internet connection. This will open by itself as soon as it can.");
  });

  it("tries when the button is pressed, and says so until the try fails", () => {
    const { again, fails } = alone(OFFLINE);
    expect(said()).toBe("");
    press();
    expect([again.mock.calls.length, said()]).toEqual([1, "Trying…"]);
    fails({ ...OFFLINE });
    expect(said()).toBe("Still can't open.");
    // Pressed again it is said again, not left standing.
    press();
    expect(said()).toBe("Trying…");
  });

  it("tries by itself, in silence: online again, looked at again, and every half minute", async () => {
    const { again, fails } = alone(OFFLINE);
    online();
    expect(said()).toBe("");
    expect(again).toHaveBeenCalledTimes(1);
    fails({ ...OFFLINE });
    look(true);
    expect(again).toHaveBeenCalledTimes(1);
    look(false);
    expect(again).toHaveBeenCalledTimes(2);
    fails({ ...OFFLINE });
    await pass(OPEN_RETRY_MS);
    expect(again).toHaveBeenCalledTimes(3);
    fails({ ...OFFLINE });
    expect(said()).toBe("");
  });

  it("opens the workspace once the device is online, with no reload", async () => {
    const w = app(unreachable());
    await settle();
    expect(heading()).toBe("Can't connect");
    w.answers(ACCOUNT);
    online();
    await settle();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Can't connect" })).toBeNull();
    expect(w.asked()).toBe(2);
    // Open, it no longer tries.
    await pass(OPEN_RETRY_MS * 3);
    online();
    await settle();
    expect(w.asked()).toBe(2);
  });

  it("shows the sign-in screen once online, to someone signed out", async () => {
    const w = app(unreachable());
    await settle();
    w.answers(new ApiError(401, "not signed in"));
    press();
    await settle();
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
  });
});

describe("negative", () => {
  it("gives a refusal's reason and leaves trying again to the person", async () => {
    const { again } = alone({ status: 403, message: "not allowed here" });
    expect(heading()).toBe("Can't open the workspace");
    expect(screen.getByText("not allowed here").className).toBe("problem");
    expect(screen.getByRole("main").textContent).not.toContain("by itself");
    online();
    look(false);
    await pass(OPEN_RETRY_MS * 2);
    expect(again).not.toHaveBeenCalled();
    press();
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("stays, without going back to Loading, while a try fails", async () => {
    const w = app(unreachable());
    await settle();
    let refuse = (_: Error) => {};
    w.answers(new Promise<Account>((_, reject) => (refuse = reject)));
    press();
    await settle();
    expect([heading(), said()]).toEqual(["Can't connect", "Trying…"]);
    await act(async () => refuse(new ApiError(502, "the server failed")));
    expect([heading(), said()]).toEqual(["Can't open the workspace", "Still can't open."]);
    expect(screen.getByRole("main").textContent).toContain("The server had a problem. This will open by itself");
  });

  it.each(["open", "read"])("says so when the device's own copy can't be %s, and opens by itself once online", async (what) => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const world = fakeWorld([page({ id: "p_a", title: "Alpha" })]);
    const { open } = world.rows;
    let closed = 0;
    world.rows.open = (id, off) => {
      if (what === "open") throw new Error("the database is damaged");
      const rows = open(id, off);
      return { ...rows, workspaces: async () => Promise.reject(new Error("the database is damaged")), close: async () => void closed++ };
    };
    const account = world.api.account;
    world.api.account = async () => Promise.reject(unreachable());
    render(<Workspace api={world.api} connect={fakeConnector().connect} rows={world.rows} path="/" navigate={() => {}} local={local} />);
    await settle();
    expect(heading()).toBe("Can't connect");
    expect(screen.getByRole("main").textContent).toContain("the pages saved on this device can't be read. Check your internet connection. This will open by itself");
    expect(screen.getByText("the database is damaged")).toBeTruthy();
    expect(closed).toBe(what === "open" ? 0 : 1);
    world.rows.open = open;
    world.api.account = account;
    online();
    await settle();
    expect(screen.getByText("Alpha")).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("leaves a slow try to finish, but being online again starts another", async () => {
    const { again } = alone(OFFLINE);
    press();
    await pass(OPEN_RETRY_MS * 2);
    look(false);
    expect(again).toHaveBeenCalledTimes(1);
    online();
    expect(again).toHaveBeenCalledTimes(2);
  });

  it("doesn't try while nobody is looking at the app", async () => {
    const { again } = alone(OFFLINE);
    look(true);
    await pass(OPEN_RETRY_MS * 4);
    expect(again).not.toHaveBeenCalled();
  });

  it("waits for a server that fails (500), not for one that refuses (499)", async () => {
    const down = alone({ status: 500, message: "failed" });
    await pass(OPEN_RETRY_MS - 1);
    expect(down.again).not.toHaveBeenCalled();
    await pass(1);
    expect(down.again).toHaveBeenCalledTimes(1);
    cleanup();
    const refused = alone({ status: 499, message: "refused" });
    await pass(OPEN_RETRY_MS);
    expect(refused.again).not.toHaveBeenCalled();
  });

  it("stops trying once it's gone", async () => {
    const { again } = alone(OFFLINE);
    cleanup();
    dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(OPEN_RETRY_MS * 2);
    expect(again).not.toHaveBeenCalled();
  });

  it("closes the rows of each try that found no workspace on the device", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const w = app(unreachable(), local, { ...ACCOUNT, workspaces: [] });
    await settle();
    expect(heading()).toBe("Can't connect");
    press();
    await settle();
    press();
    await settle();
    expect(w.rows.made.map((r) => r.rows.state.closed)).toEqual([true, true, true]);
  });

  it("ignores the answer to a try another has replaced", async () => {
    const w = app(unreachable());
    await settle();
    let late = (_: Error) => {};
    w.answers(new Promise<Account>((_, reject) => (late = reject)));
    press();
    await settle();
    w.answers(ACCOUNT);
    press();
    await settle();
    expect(screen.getByText("Alpha")).toBeTruthy();
    await act(async () => late(new ApiError(500, "late")));
    expect(screen.queryByRole("heading", { name: "Can't open the workspace" })).toBeNull();
    expect(screen.getByText("Alpha")).toBeTruthy();
  });

  it("takes a page that isn't the server's answer for no answer, and opens what the device has", async () => {
    const w = app(null as unknown as Account);
    await settle();
    expect(heading()).toBe("Can't connect");
    cleanup();
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    app({} as Account, local);
    await settle();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(w.rows.made).toHaveLength(0);
  });

  it("notes nothing when the rows of a try that failed say later that the session ended", async () => {
    const local = memoryLocal();
    local.remember({ user: { id: "u_1", name: "Ada" } });
    const w = app(unreachable(), local, { ...ACCOUNT, workspaces: [] });
    await settle();
    expect(w.rows.made).toHaveLength(1);
    await act(async () => w.rows.made[0]!.signOut());
    await settle();
    expect(heading()).toBe("Can't connect");
    expect([...local.unsentRows().keys()]).toEqual([]);
    expect(local.recall()?.user.id).toBe("u_1");
  });
});
