import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { TITLE_REF } from "@workspace/schema";
import { bounded, type OnWidth } from "./widths.ts";

/** A second press on the same edge this soon fits the column. */
const DOUBLE_MS = 400;
/** A press that moves no further than this is a press, not a drag: a hand isn't still between two quick ones. */
const STILL_PX = 3;
/** This near the table's right edge, it scrolls under the drag, this much each time. */
const EDGE_PX = 24;
const SCROLL_PX = 12;
const SCROLL_MS = 16;

/**
 * Dragging a column's right edge (decision 0161). The column follows the pointer and is saved once, when it's let go;
 * Escape, or a press the browser takes back, leaves it as it was. Two quick presses fit it instead: heard here rather
 * than as a double-click, which some browsers don't send after a press that was kept from selecting text.
 */
export function useColumnDrag(grid: RefObject<HTMLElement | null>, onWidth: OnWidth | undefined, there: (column: string) => boolean) {
  const [dragged, setDragged] = useState<{ column: string; width: number } | null>(null);
  const end = useRef<(() => void) | null>(null);
  const last = useRef<{ column: string; at: number } | null>(null);
  const still = useRef(there);
  still.current = there;
  useEffect(() => () => end.current?.(), []);

  const start = (e: ReactPointerEvent<HTMLElement>, column: string, from: number, most: number, fit: () => void) => {
    const el = grid.current;
    if (el === null || onWidth === undefined || e.button !== 0 || end.current !== null) return;
    // No text is chosen by it, and an open cell keeps the keyboard.
    e.preventDefault();
    const { pointerId, clientX, timeStamp } = e;
    if (last.current?.column === column && timeStamp - last.current.at < DOUBLE_MS) {
      last.current = null;
      return fit();
    }
    last.current = { column, at: timeStamp };
    // How far the drag itself has scrolled the table. Not how far it is scrolled: narrowing a column at the table's far
    // end makes the browser scroll back, which would narrow it again.
    let scrolled = 0;
    let x = clientX;
    let width = from;
    let moving = false;
    const follow = () => {
      moving ||= Math.abs(x - clientX) > STILL_PX;
      if (!moving) return;
      const next = Math.min(most, bounded(column, from + x - clientX + scrolled));
      if (next === width) return;
      width = next;
      last.current = null;
      setDragged({ column, width });
    };
    const scroll = setInterval(() => {
      // The names' column stays in place as the table scrolls. Only a column being widened needs more room.
      if (column === TITLE_REF || !moving || x <= clientX || x < el.getBoundingClientRect().right - EDGE_PX) return;
      const before = el.scrollLeft;
      el.scrollLeft += SCROLL_PX;
      scrolled += el.scrollLeft - before;
      follow();
    }, SCROLL_MS);
    const stop = () => {
      clearInterval(scroll);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      end.current = null;
      setDragged(null);
    };
    const move = (m: PointerEvent) => {
      if (m.pointerId !== pointerId) return;
      // Let go where nobody heard it, as over another program's window: it ends where it was last seen.
      if (m.pointerType === "mouse" && m.buttons === 0) return finish();
      x = m.clientX;
      follow();
    };
    const up = (u: PointerEvent) => {
      if (u.pointerId !== pointerId) return;
      x = u.clientX;
      follow();
      finish();
    };
    const finish = () => {
      stop();
      // Hidden or deleted by someone else meanwhile: nothing to save.
      if (width !== from && still.current(column)) onWidth(column, width, true);
    };
    const cancel = (c: PointerEvent) => c.pointerId === pointerId && stop();
    // Before a menu that is open hears it, and closes.
    const key = (k: KeyboardEvent) => {
      if (k.key !== "Escape") return;
      k.preventDefault();
      k.stopImmediatePropagation();
      stop();
    };
    // Followed outside the window too. By the table, which stays: the heading may go as it scrolls.
    try {
      el.setPointerCapture(pointerId);
    } catch {
      // The press is over already.
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    end.current = stop;
  };
  return { dragged, start };
}
