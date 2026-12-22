import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { placeMenu } from "./Menu.tsx";
import { useNarrow } from "../workspace/narrow.ts";

/** What the keyboard stops at, for a dialog that keeps it. */
export const STOPS = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

/** How a popover was closed. Only after "outside" does the keyboard stay where the press put it. */
export type Closing = "escape" | "outside" | "done";

export type PopoverProps = {
  className: string;
  label: string;
  /** What it opens beside, asked for each time: a table draws its cells afresh as it scrolls. */
  anchor: () => Element | null;
  align?: "start" | "end";
  onClose: (how: Closing) => void;
  children: ReactNode;
};

/**
 * A small dialog beside what opened it (decision 0130), inside the window; a phone's fills the screen (styles.css). What
 * it holds takes the keyboard first. Escape and a press outside close it, never the keyboard leaving: a button pressed in
 * Safari doesn't take it. What opened it counts as inside, and so does a menu opened from it.
 */
export function Popover({ className, label, anchor, align = "start", onClose, children }: PopoverProps) {
  const box = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  const latest = useRef({ anchor, onClose });
  latest.current = { anchor, onClose };

  const place = () => {
    const el = box.current;
    if (el === null) return;
    if (narrow) return void Object.assign(el.style, { left: "", top: "", maxHeight: "" });
    // Not drawn any more, as a column scrolled far away: it stays where it was.
    const beside = latest.current.anchor()?.getBoundingClientRect();
    if (beside === undefined) return;
    const { left, top, maxHeight } = placeMenu(beside, { width: el.offsetWidth, height: el.scrollHeight + 2 }, { width: document.documentElement.clientWidth, height: window.innerHeight }, align);
    Object.assign(el.style, { left: `${left}px`, top: `${top}px`, maxHeight: `${maxHeight}px` });
  };
  // After every drawing: what's in it, or what it's beside, may have changed size or place.
  useLayoutEffect(place);
  useEffect(() => {
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  });

  useEffect(() => {
    // On the document: a button that goes when pressed (Remove) leaves the keyboard on nothing.
    const onKey = (e: KeyboardEvent) => {
      const inside = box.current;
      // Prevented, it was someone else's: a menu in it, or search over it.
      if (inside === null || e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        return latest.current.onClose("escape");
      }
      if (e.key !== "Tab") return;
      const at = document.activeElement;
      const lost = at === null || at === document.body;
      if (!lost && !inside.contains(at)) return;
      const stops = [...inside.querySelectorAll<HTMLElement>(STOPS)];
      if (lost || at === (e.shiftKey ? stops[0] : stops.at(-1))) {
        e.preventDefault();
        (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
      }
    };
    const onPress = (e: Event) => {
      const inside = box.current;
      if (inside === null || !(e.target instanceof Element)) return;
      if (inside.contains(e.target) || latest.current.anchor()?.contains(e.target) === true || e.target.closest(".menu") !== null) return;
      // A field that saves as it's left does so now: once this is gone, it wouldn't hear of it.
      if (document.activeElement instanceof HTMLElement && inside.contains(document.activeElement)) document.activeElement.blur();
      latest.current.onClose("outside");
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, []);

  return (
    <div ref={box} className={className} role="dialog" aria-label={label}>
      {/* Filling the screen, it hides what it is about: it says so. The label tells a screen reader. */}
      {narrow ? (
        <p className="popover-title" aria-hidden="true">
          {label}
        </p>
      ) : null}
      {children}
    </div>
  );
}
