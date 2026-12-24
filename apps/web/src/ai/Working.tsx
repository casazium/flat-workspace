import { useEffect, useRef, useState } from "react";

/** The seconds are shown from here on, so that a quick answer isn't timed. */
export const TIMED_AFTER = 5;
/** From here on it says that it's still working: a person can't tell slow from stuck. */
export const SLOW_AFTER = 30;

/** Time gone by, as "42s" or "1m 05s". */
export const gone = (seconds: number): string => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`);

/** The three moving dots; still for a person who asked for less motion. */
export function Dots() {
  return (
    <span className="working-dots" aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

/**
 * That chat is working on an answer, from Send until it's finished (decision 0148): what it does, how long it has been,
 * and after a while that it's still going. The seconds are kept from screen readers, which would read each one.
 */
export function Working({ doing, onGrow }: { doing: string; /** A line was added: the conversation may need to scroll. */ onGrow?: () => void }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const from = Date.now();
    // By the clock, not by counting: a tab out of sight is woken less often.
    const timer = setInterval(() => setSeconds(Math.max(0, Math.floor((Date.now() - from) / 1_000))), 1_000);
    return () => clearInterval(timer);
  }, []);
  const slow = seconds >= SLOW_AFTER;
  const grow = useRef(onGrow);
  grow.current = onGrow;
  useEffect(() => {
    if (slow) grow.current?.();
  }, [slow]);
  return (
    <div className="chat-working">
      <p>
        <Dots />
        <span>{doing}…</span>
        {seconds < TIMED_AFTER ? null : (
          <span className="working-time" aria-hidden="true">
            {gone(seconds)}
          </span>
        )}
      </p>
      {slow ? <p className="hint">Still working. Longer pages take a while.</p> : null}
    </div>
  );
}
