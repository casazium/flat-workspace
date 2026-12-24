// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gone, SLOW_AFTER, TIMED_AFTER, Working } from "./Working.tsx";

/** That chat is working (decision 0148): what it does, for how long, and that it's still going. */
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const pass = (seconds: number) => act(() => void vi.advanceTimersByTime(seconds * 1_000));
const time = () => document.querySelector(".working-time")?.textContent ?? null;
const slow = () => screen.queryByText("Still working. Longer pages take a while.");

describe("positive", () => {
  it("says what it does at once, then the seconds, then that it's still working", () => {
    render(<Working doing="Thinking" />);
    expect(screen.getByText("Thinking…")).toBeTruthy();
    expect(document.querySelectorAll(".working-dots > span")).toHaveLength(3);
    expect(time()).toBeNull();
    pass(12);
    expect(time()).toBe("12s");
    expect(slow()).toBeNull();
    pass(30);
    expect(time()).toBe("42s");
    expect(slow()).not.toBeNull();
  });

  it("goes on counting when what it does changes", () => {
    const { rerender } = render(<Working doing="Thinking" />);
    pass(8);
    rerender(<Working doing="Preparing a change" />);
    expect(screen.getByText("Preparing a change…")).toBeTruthy();
    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(time()).toBe("8s");
    pass(1);
    expect(time()).toBe("9s");
  });
});

describe("negative", () => {
  it("keeps the dots and the seconds from screen readers, but not the words", () => {
    render(<Working doing="Thinking" />);
    pass(SLOW_AFTER);
    expect(document.querySelector(".working-dots")!.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".working-time")!.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText("Thinking…").closest("[aria-hidden]")).toBeNull();
    expect(slow()!.closest("[aria-hidden]")).toBeNull();
  });

  it("leaves no timer behind when it goes", () => {
    const { unmount } = render(<Working doing="Thinking" />);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("edge cases", () => {
  it("begins each part on its second, not one before", () => {
    render(<Working doing="Thinking" />);
    pass(TIMED_AFTER - 1);
    expect(time()).toBeNull();
    pass(1);
    expect(time()).toBe("5s");
    pass(SLOW_AFTER - TIMED_AFTER - 1);
    expect(slow()).toBeNull();
    pass(1);
    expect(slow()).not.toBeNull();
  });

  it("tells once that it grew, by the latest function it was given", () => {
    const first = vi.fn();
    const later = vi.fn();
    const { rerender } = render(<Working doing="Thinking" onGrow={first} />);
    pass(10);
    rerender(<Working doing="Thinking" onGrow={later} />);
    expect(later).not.toHaveBeenCalled();
    pass(60);
    expect(first).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("goes by the clock where a tab out of sight is woken late, and never below nothing where the clock is set back", () => {
    render(<Working doing="Thinking" />);
    vi.setSystemTime(Date.now() + 89_000);
    pass(1);
    expect(time()).toBe("1m 30s");
    vi.setSystemTime(Date.now() - 3_600_000);
    pass(1);
    expect(time()).toBeNull();
  });

  it("writes seconds, and minutes with two digits of seconds", () => {
    expect([0, 59, 60, 65, 600, 3_661].map(gone)).toEqual(["0s", "59s", "1m 00s", "1m 05s", "10m 00s", "61m 01s"]);
  });
});
