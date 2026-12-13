import { useEffect, useState } from "react";

/**
 * Where the "@" and "/" lists open (M5 PR 3): just below the line being typed, or above it when there isn't room below
 * and there's more above, so a list at the end of the window can be reached with a mouse. `position: fixed`.
 *
 * On a phone (M1b PR 5) the on-screen keyboard covers the window's end without making it shorter: only what can be seen
 * counts as room, so a list never opens under the keyboard. And a list is moved in from the right edge of a narrow
 * window rather than running off it.
 */
export type MenuPlace = { left: number; top?: number; bottom?: number; maxHeight: number };
type Line = { left: number; top: number; bottom: number };
/** The part of the window that can be seen, in the window's coordinates, and the window's width. */
export type Seen = { top: number; bottom: number; width: number };

/** The tallest a list gets, as in styles.css (`.slash-menu`). */
export const MENU_HEIGHT = 320;
/** The widest one, the image link's form (`.slash-menu.image-link`). */
export const MENU_WIDTH = 320;
const GAP = 4;
const EDGE = 8;

export function menuPlace(line: Line, windowHeight: number, seen: Seen = { top: 0, bottom: windowHeight, width: Number.POSITIVE_INFINITY }): MenuPlace {
  const below = seen.bottom - line.bottom - GAP - EDGE;
  const above = line.top - seen.top - GAP - EDGE;
  const left = Math.max(0, Math.min(line.left, seen.width - MENU_WIDTH - EDGE));
  const height = (room: number) => Math.max(0, Math.min(MENU_HEIGHT, room));
  if (below >= MENU_HEIGHT || below >= above) return { left, top: line.bottom + GAP, maxHeight: height(below) };
  return { left, bottom: windowHeight - line.top + GAP, maxHeight: height(above) };
}

/**
 * The layout viewport's height, which `position: fixed` measures `bottom` from. Not `innerHeight`, which on iOS can
 * follow the visual viewport when zoomed or with the keyboard up; where there's no layout (tests), `innerHeight`.
 */
export const layoutHeight = (): number => document.documentElement.clientHeight || window.innerHeight;
const layoutWidth = (): number => document.documentElement.clientWidth || window.innerWidth;

/** What can be seen of the window now: all of it, but for what a phone's keyboard or zoom hides (`visualViewport`). */
export function seenNow(): Seen {
  const height = layoutHeight();
  const view = window.visualViewport;
  if (view === null || view === undefined) return { top: 0, bottom: height, width: layoutWidth() };
  return { top: view.offsetTop, bottom: Math.min(height, view.offsetTop + view.height), width: layoutWidth() };
}

/** Draws a list again when the keyboard comes or goes, or the page under it scrolls, so it follows its line. */
export function useSeen(): void {
  const [, moved] = useState(0);
  useEffect(() => {
    const view = window.visualViewport;
    if (view === null || view === undefined) return;
    const follow = () => moved((n) => n + 1);
    view.addEventListener("resize", follow);
    view.addEventListener("scroll", follow);
    return () => {
      view.removeEventListener("resize", follow);
      view.removeEventListener("scroll", follow);
    };
  }, []);
}

/** The place for a list about the text at `pos`; the window's corner where layout isn't available (tests). */
export function placeAt(editor: { view: { coordsAtPos: (pos: number) => Line } }, pos: number): MenuPlace {
  let line: Line = { left: 0, top: 0, bottom: 0 };
  try {
    const { left, top, bottom } = editor.view.coordsAtPos(pos);
    line = { left, top, bottom };
  } catch {
    // No layout: the menu still works.
  }
  return menuPlace(line, layoutHeight(), seenNow());
}
