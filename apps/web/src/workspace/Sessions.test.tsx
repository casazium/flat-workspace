// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, type SignedInSession } from "./api.ts";
import { began, Sessions, type SessionsProps } from "./Sessions.tsx";

/** Where you're signed in (M7 PR 6b): the list, ending another session, and ending all the others. */
afterEach(cleanup);

const NOW = new Date(2026, 11, 17, 15, 0);
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 30).toISOString();
const session = (id: string, browser: string, startedAt: string, current = false): SignedInSession => ({ id, browser, startedAt, endsAt: at(24, 9), current });

/** A fake server holding `start`; returns what was asked of it. */
function mount(start: SignedInSession[], over: Partial<SessionsProps> = {}) {
  let held = [...start];
  const calls: string[] = [];
  render(
    <Sessions
      list={async () => held}
      end={async (id) => {
        calls.push(`end ${id}`);
        held = held.filter((s) => s.id !== id);
      }}
      endOthers={async () => {
        calls.push("end others");
        const ended = held.filter((s) => !s.current).length;
        held = held.filter((s) => s.current);
        return ended;
      }}
      now={() => NOW}
      {...over}
    />,
  );
  return calls;
}
const items = () => screen.getAllByRole("listitem").map((li) => li.textContent);

describe("positive", () => {
  it("lists each session with when it began, and says which is this browser", async () => {
    mount([session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "Chrome on Android", at(16, 18))]);
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    expect(items()[0]).toMatch(/^Firefox on macOS, signed in today at .+ \(this browser\)$/);
    expect(items()[1]).toMatch(/^Chrome on Android, signed in yesterday at .+Sign out$/);
    expect(within(screen.getAllByRole("listitem")[0]!).queryByRole("button")).toBeNull();
  });

  it("signs another browser out, says so, and lists what's left", async () => {
    const calls = mount([session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "Chrome on Android", at(16, 18))]);
    fireEvent.click(await screen.findByRole("button", { name: /^Sign out Chrome on Android/ }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Chrome on Android is signed out.");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(calls).toEqual(["end s_2"]);
  });

  it("signs out everywhere else when there are two or more others", async () => {
    const calls = mount([session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "Chrome on Android", at(16, 18)), session("s_3", "Safari on iPhone", at(10, 7))]);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out everywhere else" }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Signed out of 2 other browsers.");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Sign out everywhere else" })).toBeNull();
    expect(calls).toEqual(["end others"]);
  });
});

describe("negative", () => {
  it("says the list needs a connection when offline, and shows no list", async () => {
    mount([], { list: () => Promise.reject(new ApiError(0, "offline")) });
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "That needs a connection. Try again once you're online.");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says why signing a browser out failed, and keeps it listed", async () => {
    mount([session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "Chrome on Android", at(16, 18))], { end: () => Promise.reject(new ApiError(500, "server error")) });
    fireEvent.click(await screen.findByRole("button", { name: /^Sign out Chrome on Android/ }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "That didn't work: server error");
    // The list is read again after, and the problem stays shown.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("alert")).toHaveProperty("textContent", "That didn't work: server error");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});

describe("edge cases", () => {
  it("offers no 'everywhere else' with one other session or none, and says 'browser' for one", async () => {
    mount([session("s_1", "Firefox on macOS", at(17, 9), true)]);
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    mount([session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "A browser", at(1, 0))], { endOthers: async () => 1 });
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "Sign out everywhere else" })).toBeNull();
  });

  it("counts a session another tab already ended as signed out", async () => {
    let held = [session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "Chrome on Android", at(16, 18))];
    mount([], { list: async () => held, end: async () => ((held = held.slice(0, 1)), Promise.reject(new ApiError(404, "no such session"))) });
    fireEvent.click(await screen.findByRole("button", { name: /^Sign out Chrome on Android/ }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Chrome on Android is signed out.");
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
  });

  it("offers to try the list again after it failed to load, and shows it once it loads", async () => {
    let fail = true;
    mount([], { list: async () => (fail ? Promise.reject(new ApiError(0, "offline")) : [session("s_1", "Firefox on macOS", at(17, 9), true)]) });
    await screen.findByRole("alert");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("takes one action at a time: buttons are disabled until it's done", async () => {
    let finish = () => {};
    const calls = mount([session("s_1", "Firefox on macOS", at(17, 9), true), session("s_2", "Chrome on Android", at(16, 18)), session("s_3", "Safari on iPhone", at(10, 7))], {
      end: (id) => new Promise<void>((resolve) => ((finish = resolve), calls.push(`end ${id}`))),
    });
    const first = await screen.findByRole("button", { name: /^Sign out Chrome on Android/ });
    fireEvent.click(first);
    fireEvent.click(screen.getByRole("button", { name: /^Sign out Safari on iPhone/ }));
    expect((screen.getByRole("button", { name: "Sign out everywhere else" }) as HTMLButtonElement).disabled).toBe(true);
    finish();
    await screen.findByRole("status");
    expect(calls).toEqual(["end s_2"]);
  });

  it("names the day across a month's end and a year's, and says today just after midnight", () => {
    expect(began(new Date(2027, 0, 1, 0, 5).toISOString(), new Date(2027, 0, 1, 0, 10))).toMatch(/^today at /);
    expect(began(new Date(2026, 11, 31, 23, 55).toISOString(), new Date(2027, 0, 1, 0, 10))).toMatch(/^yesterday at /);
    expect(began(new Date(2026, 10, 30, 12, 0).toISOString(), new Date(2026, 11, 2, 12, 0))).toMatch(/^30 Nov at |^Nov 30 at /);
  });
});
