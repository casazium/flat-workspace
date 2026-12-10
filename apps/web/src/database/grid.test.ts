import { describe, expect, it } from "vitest";
import { moved, OVERSCAN, scrollTo, windowOf } from "./grid.ts";

/** Which rows and columns the table draws (M3 PR 3), and where keys move the active cell. */
describe("positive", () => {
  it("draws what is in view and a few either side", () => {
    expect(windowOf(0, 340, 34, 10_000)).toEqual({ start: 0, end: 10 + OVERSCAN });
    expect(windowOf(3400, 340, 34, 10_000)).toEqual({ start: 100 - OVERSCAN, end: 110 + OVERSCAN });
    expect(windowOf(3400, 340, 34, 10_000, 0)).toEqual({ start: 100, end: 110 });
    // Part of a row at each edge counts as in view.
    expect(windowOf(17, 340, 34, 10_000, 0)).toEqual({ start: 0, end: 11 });
  });

  it("scrolls as little as shows a cell whole, under a sticky header", () => {
    // Already in view: no change.
    expect(scrollTo(3, 0, 340, 34, 36)).toBe(0);
    // Below the view: its bottom meets the view's.
    expect(scrollTo(20, 0, 340, 34, 36)).toBe(21 * 34 - (340 - 36));
    // Above the view: its top meets the view's.
    expect(scrollTo(2, 500, 340, 34, 36)).toBe(68);
  });

  it("moves the active cell with the arrows, a page, and to either end of a row", () => {
    const at = { row: 5, column: 2 };
    expect(moved(at, "ArrowUp", 100, 4)).toEqual({ row: 4, column: 2 });
    expect(moved(at, "ArrowDown", 100, 4)).toEqual({ row: 6, column: 2 });
    expect(moved(at, "ArrowLeft", 100, 4)).toEqual({ row: 5, column: 1 });
    expect(moved(at, "ArrowRight", 100, 4)).toEqual({ row: 5, column: 3 });
    expect(moved(at, "PageDown", 100, 4, 8)).toEqual({ row: 13, column: 2 });
    expect(moved(at, "PageUp", 100, 4, 3)).toEqual({ row: 2, column: 2 });
    expect(moved(at, "Home", 100, 4)).toEqual({ row: 5, column: 0 });
    expect(moved(at, "End", 100, 4)).toEqual({ row: 5, column: 3 });
  });
});

describe("negative", () => {
  it("draws nothing of nothing, or of items with no size", () => {
    expect(windowOf(0, 340, 34, 0)).toEqual({ start: 0, end: 0 });
    expect(windowOf(0, 340, 34, -3)).toEqual({ start: 0, end: 0 });
    expect(windowOf(0, 340, 0, 50)).toEqual({ start: 0, end: 0 });
  });

  it("ignores keys that don't move, and moves nowhere in an empty table", () => {
    for (const key of ["Enter", "a", "Tab", "Escape", " "]) expect(moved({ row: 0, column: 0 }, key, 10, 3)).toBeUndefined();
    expect(moved({ row: 0, column: 0 }, "ArrowDown", 0, 3)).toBeUndefined();
    expect(moved({ row: 0, column: 0 }, "ArrowDown", 3, 0)).toBeUndefined();
  });

  it("treats a negative or broken scroll offset as the top", () => {
    expect(windowOf(-500, 340, 34, 100, 0)).toEqual({ start: 0, end: 10 });
    expect(windowOf(Number.NaN, 340, 34, 100, 0)).toEqual({ start: 0, end: 10 });
    expect(windowOf(0, -10, 34, 100, 0)).toEqual({ start: 0, end: 1 });
  });
});

describe("edge cases", () => {
  it("stops at the last item when scrolled past the end, and still draws one", () => {
    expect(windowOf(1_000_000, 340, 34, 50, 0)).toEqual({ start: 49, end: 50 });
    expect(windowOf(1_000_000, 340, 34, 50)).toEqual({ start: 49 - OVERSCAN, end: 50 });
    expect(windowOf(0, 340, 34, 1)).toEqual({ start: 0, end: 1 });
    expect(windowOf(0, 0, 34, 100, 0)).toEqual({ start: 0, end: 1 });
  });

  it("keeps the active cell inside the table at every edge", () => {
    expect(moved({ row: 0, column: 0 }, "ArrowUp", 10, 3)).toEqual({ row: 0, column: 0 });
    expect(moved({ row: 0, column: 0 }, "ArrowLeft", 10, 3)).toEqual({ row: 0, column: 0 });
    expect(moved({ row: 9, column: 2 }, "ArrowDown", 10, 3)).toEqual({ row: 9, column: 2 });
    expect(moved({ row: 9, column: 2 }, "ArrowRight", 10, 3)).toEqual({ row: 9, column: 2 });
    expect(moved({ row: 2, column: 1 }, "PageUp", 10, 3)).toEqual({ row: 0, column: 1 });
    expect(moved({ row: 8, column: 1 }, "PageDown", 10, 3)).toEqual({ row: 9, column: 1 });
    // A cell left outside by rows that went away comes back in.
    expect(moved({ row: 40, column: 9 }, "ArrowUp", 10, 3)).toEqual({ row: 9, column: 2 });
  });

  it("shows a cell taller than the view from its top, and one exactly filling it unchanged", () => {
    expect(scrollTo(4, 0, 20, 34)).toBe(4 * 34 + 34 - 34);
    expect(scrollTo(0, 0, 34, 34)).toBe(0);
    expect(scrollTo(1, 34, 34, 34)).toBe(34);
  });
});
