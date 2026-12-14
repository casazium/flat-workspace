import { useSyncExternalStore } from "react";

/**
 * A phone's width (M1b plan, "Phones"): below 720 px the page list is a drawer and panels are full-height sheets. The
 * same width as the stylesheet's `@media (max-width: 720px)`, which lays them out; this tells the components, so a closed
 * drawer can't be reached by the keyboard or a screen reader and a sheet can be closed.
 */
export const NARROW = "(max-width: 720px)";

type Media = Pick<MediaQueryList, "matches" | "addEventListener" | "removeEventListener">;
/** The query, or null where there's no `matchMedia` (tests without a layout): a desktop then. */
const query = (): Media | null => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(NARROW) : null);

const subscribe = (changed: () => void) => {
  const media = query();
  if (media === null) return () => {};
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
};
const narrowNow = () => query()?.matches ?? false;

/** Whether the window is a phone's width now; follows it as the window is resized or the phone turned. */
export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, narrowNow, () => false);
}
