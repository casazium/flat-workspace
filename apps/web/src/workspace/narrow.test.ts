// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NARROW, useNarrow } from "./narrow.ts";

/** Whether the window is a phone's width (M1b PR 5), as the stylesheet's 720 px. */
afterEach(() => vi.restoreAllMocks());

function fakeMedia(matches: boolean) {
  const listeners = new Set<() => void>();
  const asked: string[] = [];
  const media = { matches, addEventListener: (_: string, l: () => void) => void listeners.add(l), removeEventListener: (_: string, l: () => void) => void listeners.delete(l) };
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => (asked.push(query), media as unknown as MediaQueryList));
  return { media, listeners, asked, change: (to: boolean) => act(() => ((media.matches = to), listeners.forEach((l) => l()))) };
}

describe("positive", () => {
  it("asks the stylesheet's width and answers with it", () => {
    const m = fakeMedia(true);
    expect(renderHook(() => useNarrow()).result.current).toBe(true);
    expect(new Set(m.asked)).toEqual(new Set([NARROW]));
    expect(NARROW).toBe("(max-width: 720px)");
  });

  it("follows the window as it changes", () => {
    const m = fakeMedia(false);
    const { result } = renderHook(() => useNarrow());
    expect(result.current).toBe(false);
    m.change(true);
    expect(result.current).toBe(true);
    m.change(false);
    expect(result.current).toBe(false);
  });
});

describe("negative", () => {
  it("is a desktop where the window can't say (no matchMedia)", () => {
    const real = window.matchMedia;
    // @ts-expect-error: a window without matchMedia, as some test environments have.
    delete window.matchMedia;
    try {
      expect(renderHook(() => useNarrow()).result.current).toBe(false);
    } finally {
      window.matchMedia = real;
    }
  });
});

describe("edge cases", () => {
  it("stops listening once nothing uses it", () => {
    const m = fakeMedia(false);
    const { unmount } = renderHook(() => useNarrow());
    expect(m.listeners.size).toBe(1);
    unmount();
    expect(m.listeners.size).toBe(0);
  });

  it("draws once for a change that changes nothing", () => {
    const m = fakeMedia(true);
    let renders = 0;
    renderHook(() => (renders++, useNarrow()));
    const before = renders;
    m.change(true);
    expect(renders).toBe(before);
  });
});
