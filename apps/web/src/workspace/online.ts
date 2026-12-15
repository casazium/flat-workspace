import { useSyncExternalStore } from "react";

const subscribe = (change: () => void) => {
  addEventListener("online", change);
  addEventListener("offline", change);
  return () => {
    removeEventListener("online", change);
    removeEventListener("offline", change);
  };
};

/** Whether the browser thinks it's online now; it can be wrong one way only, so a request that fails still says so. */
export const onlineNow = (): boolean => navigator.onLine !== false;

/**
 * Whether the browser thinks it's online, followed as it changes. Use it in the small component that shows it, not in
 * the workspace: a change draws again whatever uses it, in every open tab at once.
 */
export const useOnline = (): boolean => useSyncExternalStore(subscribe, onlineNow);
