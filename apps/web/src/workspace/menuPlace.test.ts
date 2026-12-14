// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutHeight, MENU_HEIGHT, MENU_WIDTH, menuPlace, placeAt, seenNow, useSeen } from "./menuPlace.ts";

afterEach(() => {
  vi.restoreAllMocks();
  setView(undefined);
});
/** happy-dom has no visualViewport: one is put on the window, or taken off it. */
const setView = (value: unknown) => Object.defineProperty(window, "visualViewport", { value, configurable: true, writable: true });
/** A visualViewport: what a phone's keyboard leaves of the window. */
function fakeView(view: { offsetTop: number; height: number }) {
  const listeners = new Map<string, Set<() => void>>();
  const v = { ...view, addEventListener: (t: string, l: () => void) => void (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(l), removeEventListener: (t: string, l: () => void) => void listeners.get(t)?.delete(l) };
  setView(v);
  return { listeners, fire: (t: string) => act(() => listeners.get(t)?.forEach((l) => l())) };
}

/** Where the "@" and "/" lists open (M5 PR 3). */
const line = (top: number) => ({ left: 40, top, bottom: top + 20 });

describe("positive", () => {
  it("opens below the line where the list fits", () => {
    expect(menuPlace(line(100), 800)).toEqual({ left: 40, top: 124, maxHeight: MENU_HEIGHT });
  });

  it("opens above a line near the window's end, its end just above the line", () => {
    expect(menuPlace(line(760), 800)).toEqual({ left: 40, bottom: 44, maxHeight: MENU_HEIGHT });
  });

  it("asks the editor where the text is", () => {
    const asked: number[] = [];
    const editor = { view: { coordsAtPos: (pos: number) => (asked.push(pos), line(10)) } };
    expect(placeAt(editor, 7)).toEqual(menuPlace(line(10), layoutHeight(), seenNow()));
    expect(asked).toEqual([7]);
  });

  it("opens above a line the keyboard would cover the list under (M1b PR 5)", () => {
    // An 800 px window with a 340 px keyboard: the line at 400 has 40 px of room below it that can be seen.
    const at = menuPlace(line(400), 800, { top: 0, bottom: 460, width: 375 });
    expect(at).toEqual({ left: 40, bottom: 404, maxHeight: MENU_HEIGHT });
    // Without the keyboard it opens below.
    expect(menuPlace(line(400), 800, { top: 0, bottom: 800, width: 375 }).top).toBe(424);
  });

  it("reads what can be seen from the visualViewport, and the whole window without one", () => {
    fakeView({ offsetTop: 50, height: 400 });
    expect(seenNow()).toEqual({ top: 50, bottom: Math.min(layoutHeight(), 450), width: document.documentElement.clientWidth || window.innerWidth });
    setView(null);
    expect(seenNow()).toEqual({ top: 0, bottom: layoutHeight(), width: document.documentElement.clientWidth || window.innerWidth });
  });

  it("draws again when the keyboard comes or the page under it scrolls", () => {
    const v = fakeView({ offsetTop: 0, height: 400 });
    let renders = 0;
    renderHook(() => (renders++, useSeen()));
    const before = renders;
    v.fire("resize");
    v.fire("scroll");
    expect(renders).toBe(before + 2);
  });
});

describe("negative", () => {
  it("still gives a place when there is no layout to ask", () => {
    const editor = { view: { coordsAtPos: () => { throw new Error("no layout"); } } };
    expect(placeAt(editor, 1)).toMatchObject({ left: 0, top: 4 });
  });
});

describe("edge cases", () => {
  it("never reaches past the window, whichever side it takes", () => {
    for (let height = 60; height <= 900; height += 20) {
      for (let top = 0; top <= height - 20; top += 5) {
        const at = menuPlace(line(top), height);
        if (at.top !== undefined) expect(at.top + at.maxHeight).toBeLessThanOrEqual(Math.max(height, at.top));
        else expect(height - at.bottom! - at.maxHeight).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("takes the roomier side in a window too short for the list, below when they're equal, and shrinks to fit", () => {
    expect(menuPlace(line(50), 300)).toEqual({ left: 40, top: 74, maxHeight: 218 });
    expect(menuPlace(line(200), 300)).toEqual({ left: 40, bottom: 104, maxHeight: 188 });
    expect(menuPlace(line(100), 220)).toMatchObject({ top: 124, maxHeight: 88 });
    // Just fits, though there is more above; one pixel less doesn't.
    const fits = 20 + 12 + MENU_HEIGHT;
    expect(menuPlace(line(500), 500 + fits).top).toBe(524);
    expect(menuPlace(line(500), 499 + fits).bottom).toBe(fits + 3);
  });

  it("keeps a list off a narrow window's right edge, and leaves it be where there's room", () => {
    expect(menuPlace({ left: 300, top: 100, bottom: 120 }, 800, { top: 0, bottom: 800, width: 375 }).left).toBe(375 - MENU_WIDTH - 8);
    expect(menuPlace({ left: 20, top: 100, bottom: 120 }, 800, { top: 0, bottom: 800, width: 375 }).left).toBe(20);
    // Narrower than the list itself: at the left edge, never past it.
    expect(menuPlace({ left: 100, top: 100, bottom: 120 }, 800, { top: 0, bottom: 800, width: 200 }).left).toBe(0);
  });

  it("counts room above from the top of what can be seen, when the page is scrolled under a keyboard", () => {
    // Seen from 300 to 600: a line at 350 has 38 px above it to see, more below.
    expect(menuPlace(line(350), 900, { top: 300, bottom: 600, width: 1000 })).toEqual({ left: 40, top: 374, maxHeight: 600 - 370 - 12 });
    // Near the bottom of what's seen, above wins, its room measured from 300.
    expect(menuPlace(line(560), 900, { top: 300, bottom: 600, width: 1000 })).toEqual({ left: 40, bottom: 900 - 560 + 4, maxHeight: 560 - 300 - 12 });
  });

  it("measures from the layout viewport, not innerHeight, which iOS can shrink with the keyboard or zoom", () => {
    const client = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(700);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(400);
    expect(layoutHeight()).toBe(700);
    setView(null);
    expect(seenNow().bottom).toBe(700);
    // No layout at all (some test environments): innerHeight.
    client.mockReturnValue(0);
    expect(layoutHeight()).toBe(400);
  });

  it("stops listening to the viewport once the list is gone, and does nothing without one", () => {
    const v = fakeView({ offsetTop: 0, height: 400 });
    const { unmount } = renderHook(() => useSeen());
    expect(v.listeners.get("resize")?.size).toBe(1);
    unmount();
    expect(v.listeners.get("resize")?.size).toBe(0);
    expect(v.listeners.get("scroll")?.size).toBe(0);
    setView(null);
    expect(() => renderHook(() => useSeen()).unmount()).not.toThrow();
  });

  it("gives no height, never a negative one, to a line scrolled out of the window", () => {
    expect(menuPlace({ left: 0, top: -500, bottom: 2000 }, 800).maxHeight).toBe(0);
  });
});
