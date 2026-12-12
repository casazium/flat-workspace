// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { MENU_HEIGHT, menuPlace, placeAt } from "./menuPlace.ts";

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
    expect(placeAt(editor, 7)).toEqual(menuPlace(line(10), window.innerHeight));
    expect(asked).toEqual([7]);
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

  it("gives no height, never a negative one, to a line scrolled out of the window", () => {
    expect(menuPlace({ left: 0, top: -500, bottom: 2000 }, 800).maxHeight).toBe(0);
  });
});
