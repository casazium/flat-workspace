import { useEffect, useState } from "react";
import { Icon } from "../ui/Icon.tsx";

/** How long the notice stays when nobody is at it. The trash has the page after that. */
export const NOTICE_MS = 10_000;

/** What was just moved to the trash, with a way back (decision 0124). It waits while the pointer or the keyboard is on
 * it. Drawn inside a live region that is always there. */
export function TrashedNotice({ title, onUndo, onClose }: { title: string; onUndo: () => void; onClose: () => void }) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (held) return;
    const wait = setTimeout(onClose, NOTICE_MS);
    return () => clearTimeout(wait);
    // Not on each new `onClose`, which would start the wait again whenever the workspace is drawn.
  }, [held]);
  return (
    <div className="trashed-notice" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <span className="what">Moved “{title}” to the trash.</span>
      <button type="button" className="link" onClick={onUndo}>
        Undo
      </button>
      <button type="button" className="link" aria-label="Dismiss" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}
