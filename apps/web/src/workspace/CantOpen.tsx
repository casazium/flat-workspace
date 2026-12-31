import { useEffect, useRef, useState } from "react";
import { TabTitle } from "../tabTitle.ts";

/** How often the app tries again to open by itself while it couldn't. */
export const OPEN_RETRY_MS = 30_000;

/**
 * Why the workspace couldn't open. `status` is the server's answer: 0 for none, and null for a fault in the app itself.
 * `unreadable` is what went wrong with the copy saved on this device, which was tried because the server gave no answer.
 */
export interface OpenFailure {
  readonly status: number | null;
  readonly message: string;
  readonly unreadable?: string;
}

/** Whether waiting can help: the server gave no answer, or failed. Anything else is the person's to try again. */
const passes = ({ status }: OpenFailure): boolean => status === 0 || (status !== null && status >= 500);

/**
 * Shown instead of the workspace when it can't open and this device has nothing saved to open instead (decision 0197).
 * An installed app has no reload button, so this has to be a way out: a button, and, for what passes, tries of its own
 * once the device is online, once the app is looked at again, and every half minute. `failure` is a new object for each
 * try that failed. The screen stays while it tries, so nothing jumps under a finger or a screen reader.
 */
export function CantOpen({ failure, again }: { failure: OpenFailure; again: () => void }) {
  // What a pressed try has to say; the app's own tries are silent, or a screen reader would speak every half minute.
  const [said, setSaid] = useState<"" | "Trying…" | "Still can't open.">("");
  const busy = useRef(false);
  const latest = useRef(again);
  latest.current = again;
  const retry = () => {
    busy.current = true;
    latest.current();
  };
  useEffect(() => {
    busy.current = false;
    setSaid((was) => (was === "" ? "" : "Still can't open."));
  }, [failure]);
  const waits = passes(failure);
  useEffect(() => {
    if (!waits) return;
    // A try under way is left to finish, as on a slow connection each would be cut short by the next. Being online
    // again starts one anyway: the one under way was sent into nothing.
    const quietly = () => {
      if (!busy.current && document.visibilityState !== "hidden") retry();
    };
    addEventListener("online", retry);
    document.addEventListener("visibilitychange", quietly);
    const timer = setInterval(quietly, OPEN_RETRY_MS);
    return () => {
      removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", quietly);
      clearInterval(timer);
    };
  }, [waits]);
  const unreachable = failure.status === 0;
  return (
    <main className="page narrow">
      <TabTitle what={unreachable ? "Can't connect" : "Can't open"} />
      <h1>{unreachable ? "Can't connect" : "Can't open the workspace"}</h1>
      <p>
        {unreachable
          ? `The server can't be reached, and ${failure.unreadable === undefined ? "no pages are saved on this device to show without it" : "the pages saved on this device can't be read"}. Check your internet connection.`
          : waits
            ? "The server had a problem."
            : "Something went wrong."}
        {waits ? " This will open by itself as soon as it can." : null}
      </p>
      {unreachable && failure.unreadable === undefined ? null : <p className="problem">{failure.unreadable ?? failure.message}</p>}
      <button
        type="button"
        onClick={() => {
          setSaid("Trying…");
          retry();
        }}
      >
        Try again
      </button>
      <p role="status" className="hint">
        {said}
      </p>
    </main>
  );
}
