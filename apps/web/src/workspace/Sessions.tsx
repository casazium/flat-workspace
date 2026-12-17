import { useEffect, useRef, useState } from "react";
import type { SignedInSession } from "./api.ts";

/**
 * Where you're signed in (M7 PR 6b; docs/design/m7-6b-sessions.md): each session, when it began, and "Sign out" for the
 * others. Ending one signs that browser out and closes its pages at once. Signing out here is the button beside the
 * account, which also clears the device; this list only ends the others.
 */

export type SessionsProps = {
  list: () => Promise<SignedInSession[]>;
  end: (id: string) => Promise<void>;
  endOthers: () => Promise<number>;
  /** Today, for saying when each began; a parameter so tests can fix it. */
  now?: () => Date;
};

const message = (e: unknown) => ((e as { status?: number }).status === 0 ? "That needs a connection. Try again once you're online." : `That didn't work: ${(e as Error).message}`);

/** "today at 09:14", "yesterday at 18:02" or "12 Dec at 08:30", in the browser's own locale. */
export function began(iso: string, now: Date): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  return `${at.toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${time}`;
}

export function Sessions({ list, end, endOthers, now = () => new Date() }: SessionsProps) {
  const [sessions, setSessions] = useState<SignedInSession[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const listNow = useRef(list);
  listNow.current = list;
  const mounted = useRef(true);

  const load = () =>
    listNow.current().then(
      (found) => {
        if (mounted.current) setSessions(found);
      },
      (error: unknown) => mounted.current && setProblem(message(error)),
    );
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, []);

  const act = (work: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    setSaid(null);
    work()
      .then(
        (done) => mounted.current && setSaid(done),
        (error: unknown) => mounted.current && setProblem(message(error)),
      )
      .then(load)
      .finally(() => mounted.current && setBusy(false));
  };

  const others = (sessions ?? []).filter((s) => !s.current);
  const today = now();
  return (
    <section className="members sessions" aria-labelledby="sessions-heading">
      <h2 id="sessions-heading">Where you're signed in</h2>
      {sessions === null ? (
        problem === null ? <p>Loading…</p> : null
      ) : (
        <ul>
          {sessions.map((s) => (
            <li key={s.id}>
              <span>
                {s.browser}, signed in {began(s.startedAt, today)}
                {s.current ? <strong> (this browser)</strong> : null}
              </span>
              {s.current ? null : (
                <button type="button" disabled={busy} aria-label={`Sign out ${s.browser}, signed in ${began(s.startedAt, today)}`} onClick={() =>
                    act(async () => {
                      // Already ended, say from another tab: it's signed out all the same.
                      await end(s.id).catch((error: unknown) => {
                        if ((error as { status?: number }).status !== 404) throw error;
                      });
                      return `${s.browser} is signed out.`;
                    })
                  }
                >
                  Sign out
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {others.length > 1 ? (
        <button type="button" disabled={busy} onClick={() => act(async () => ((n) => `Signed out of ${n} other ${n === 1 ? "browser" : "browsers"}.`)(await endOthers()))}>
          Sign out everywhere else
        </button>
      ) : null}
      {said === null ? null : <p role="status">{said}</p>}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {sessions === null && problem !== null ? (
        <button
          type="button"
          onClick={() => {
            setProblem(null);
            void load();
          }}
        >
          Try again
        </button>
      ) : null}
    </section>
  );
}
