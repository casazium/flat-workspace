import { STOPS } from "../ui/Popover.tsx";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** What holds the open dialog against a stray press. */
const Held = createContext<Set<object> | null>(null);

/** While `on`, a press beside the dialog this is in leaves it open: it shows something that won't be shown again. */
export function useDialogHold(on: boolean): void {
  const held = useContext(Held);
  useEffect(() => {
    if (!on || held === null) return;
    const mine = {};
    held.add(mine);
    return () => void held.delete(mine);
  }, [on, held]);
}

export type DialogProps = {
  /** The dialog's own class, for its contents' styles. */
  className: string;
  /** The id of the heading that names it. */
  labelledBy: string;
  /** The id of what is read out with it as it opens. */
  describedBy?: string;
  onClose: () => void;
  /** Escape and a press beside it don't close it: something in it is under way. */
  busy?: boolean;
  /** "alertdialog" for a question that has to be answered before going on. */
  role?: "dialog" | "alertdialog";
  children: ReactNode;
};

/**
 * A dialog over the page (decision 0124), wherever the page is scrolled to; over the whole screen on a phone. It takes
 * the keyboard as it opens, keeps it, and gives it back to what had it. Not the browser's own `<dialog>`: that is drawn
 * over everything, and the notice of a new version has to stay above this on a phone.
 */
export function Dialog({ className, labelledBy, describedBy, onClose, busy = false, role = "dialog", children }: DialogProps) {
  const box = useRef<HTMLDivElement>(null);
  const held = useRef(new Set<object>()).current;
  const latest = useRef({ onClose, busy });
  latest.current = { onClose, busy };
  // Read while drawing, not once drawn: the page behind is inert by then, and Safari may already have taken the
  // keyboard from what opened this.
  const [before] = useState(() => document.activeElement);
  useEffect(() => {
    // Unless a field in it has it already.
    if (box.current?.contains(document.activeElement) !== true) box.current?.focus();
    // On the document, not the dialog: a button that goes when pressed (Stop sharing) leaves the keyboard on nothing.
    const onKey = (e: KeyboardEvent) => {
      const inside = box.current;
      // Prevented, it was someone else's: search opened over this one, or a list in it.
      if (inside === null || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (!latest.current.busy) latest.current.onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const stops = [...inside.querySelectorAll<HTMLElement>(STOPS)];
      const at = document.activeElement;
      const first = stops[0] ?? inside;
      const last = stops.at(-1) ?? inside;
      const out = !inside.contains(at);
      if (e.shiftKey ? out || at === inside || at === first : out || at === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // Whatever took the keyboard meanwhile (the page this opened) keeps it.
      const now = document.activeElement;
      if (before instanceof HTMLElement && before.isConnected && (now === null || now === document.body)) before.focus({ preventScroll: true });
    };
  }, [before]);
  return (
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && held.size === 0 && onClose()}>
      <div ref={box} className={`dialog ${className}`} role={role} aria-modal="true" aria-labelledby={labelledBy} aria-describedby={describedBy} tabIndex={-1}>
        <Held.Provider value={held}>{children}</Held.Provider>
      </div>
    </div>
  );
}
