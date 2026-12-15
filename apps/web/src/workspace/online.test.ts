// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onlineNow, useOnline } from "./online.ts";

/** Whether the browser is online, for the parts that show it (the template picker, Ask AI, chat). */
afterEach(() => vi.restoreAllMocks());

const say = (online: boolean | undefined) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(online as boolean);

describe("positive", () => {
  it("follows the browser as it goes offline and comes back", () => {
    const online = say(true);
    const { result } = renderHook(() => useOnline());
    expect(result.current).toBe(true);
    online.mockReturnValue(false);
    act(() => void dispatchEvent(new Event("offline")));
    expect(result.current).toBe(false);
    online.mockReturnValue(true);
    act(() => void dispatchEvent(new Event("online")));
    expect(result.current).toBe(true);
  });
});

describe("negative", () => {
  it("only a browser that says it's offline is: one that can't tell counts as online", () => {
    say(undefined);
    expect(onlineNow()).toBe(true);
    say(false);
    expect(onlineNow()).toBe(false);
  });

  it("an event that changes nothing draws nothing again", () => {
    say(true);
    let draws = 0;
    renderHook(() => {
      draws++;
      return useOnline();
    });
    const before = draws;
    act(() => void dispatchEvent(new Event("online")));
    expect(draws).toBe(before);
  });
});

describe("edge cases", () => {
  it("stops listening once nothing uses it", () => {
    const online = say(true);
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const { result, unmount } = renderHook(() => useOnline());
    const listened = added.mock.calls.filter(([type]) => type === "online" || type === "offline").map(([type]) => type);
    expect(listened.sort()).toEqual(["offline", "online"]);
    unmount();
    expect(removed.mock.calls.filter(([type]) => type === "online" || type === "offline").map(([type]) => type).sort()).toEqual(["offline", "online"]);
    online.mockReturnValue(false);
    act(() => void dispatchEvent(new Event("offline")));
    expect(result.current).toBe(true);
  });
});
