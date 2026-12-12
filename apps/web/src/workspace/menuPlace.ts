/**
 * Where the "@" and "/" lists open (M5 PR 3): just below the line being typed, or above it when there isn't room below
 * and there's more above, so a list at the end of the window can be reached with a mouse. `position: fixed`.
 */
export type MenuPlace = { left: number; top?: number; bottom?: number; maxHeight: number };
type Line = { left: number; top: number; bottom: number };

/** The tallest a list gets, as in styles.css (`.slash-menu`). */
export const MENU_HEIGHT = 320;
const GAP = 4;
const EDGE = 8;

export function menuPlace(line: Line, windowHeight: number): MenuPlace {
  const below = windowHeight - line.bottom - GAP - EDGE;
  const above = line.top - GAP - EDGE;
  const height = (room: number) => Math.max(0, Math.min(MENU_HEIGHT, room));
  if (below >= MENU_HEIGHT || below >= above) return { left: line.left, top: line.bottom + GAP, maxHeight: height(below) };
  return { left: line.left, bottom: windowHeight - line.top + GAP, maxHeight: height(above) };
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
  return menuPlace(line, window.innerHeight);
}
