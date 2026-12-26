import { useEffect, useReducer, useRef, type RefObject } from "react";

/** A click comes with the release that made it. A touch's can come a moment after; one that never comes is waited for no longer. */
export const CLICK_MS = 350;

/**
 * `values` as they were when `area` was pressed, until it's let go. What is drawn in a list from things that arrive by
 * themselves would otherwise move under a press, and its click would land on nothing, or on what took its place.
 */
export function useStill<const T extends readonly unknown[]>(values: T, area: RefObject<HTMLElement | null>): T {
  const held = useRef(false);
  const latest = useRef(values);
  const shown = useRef(values);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  latest.current = values;
  if (!held.current) shown.current = values;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const letGo = () => {
      clearTimeout(timer);
      if (!held.current) return;
      held.current = false;
      // Most presses hold nothing back, and drawing a long list again for them would be felt.
      if (latest.current.some((value, n) => !Object.is(value, shown.current[n]))) redraw();
    };
    const down = (e: PointerEvent) => {
      clearTimeout(timer);
      if (e.button === 0 && e.target instanceof Node && area.current?.contains(e.target)) held.current = true;
      else letGo();
    };
    const soon = (ms: number) => () => {
      if (!held.current) return;
      clearTimeout(timer);
      timer = setTimeout(letGo, ms);
    };
    const up = soon(CLICK_MS);
    // After what was clicked has answered.
    const clicked = soon(0);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("click", clicked, true);
    // A drag, a scroll, a menu of the browser's or another window took the press: it makes no click.
    for (const lost of ["pointercancel", "contextmenu", "blur"]) window.addEventListener(lost, letGo);
    return () => {
      clearTimeout(timer);
      held.current = false;
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("click", clicked, true);
      for (const lost of ["pointercancel", "contextmenu", "blur"]) window.removeEventListener(lost, letGo);
    };
  }, [area]);
  return shown.current;
}
