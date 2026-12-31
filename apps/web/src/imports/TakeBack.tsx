import { useEffect, useRef, useState } from "react";
import { type Look } from "./client.ts";
import { canGo, lookLines, messageOf, whyLabel } from "./model.ts";

/** Take this import back (decision 0154): says what goes and what stays, then asks. */
export function TakeBack({ look, takeBack, openPage }: { look: () => Promise<Look>; takeBack: () => Promise<void>; openPage: (id: string) => void }) {
  const [seen, setSeen] = useState<Look | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const live = useRef(true);
  const lines = useRef<HTMLDivElement>(null);
  const ask = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // The button that was pressed is gone: whoever used it with a keyboard or screen reader is taken to what it says, and
  // back to it afterwards.
  useEffect(() => {
    if (seen !== null) {
      asked.current = true;
      lines.current?.focus();
    } else if (asked.current && !busy) {
      asked.current = false;
      ask.current?.focus();
    }
  }, [seen, busy]);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      // What it said may no longer hold, so it's looked at again before asking again.
      if (live.current) (setSeen(null), setProblem(messageOf(error)));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const alert =
    problem === null ? null : (
      <p className="problem" role="alert">
        {problem}
      </p>
    );
  if (seen === null) {
    return (
      <>
        {alert}
        <p>
          <button
            ref={ask}
            type="button"
            className="link danger"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const found = await look();
                if (live.current) setSeen(found);
              })
            }
          >
            {busy ? "Checking…" : "Take this import back"}
          </button>
        </p>
      </>
    );
  }
  return (
    <section className="import-back" aria-labelledby="import-back-title">
      <h2 id="import-back-title">Take this import back?</h2>
      <div ref={lines} role="group" aria-labelledby="import-back-title" tabIndex={-1} data-testid="import-back-lines">
        {lookLines(seen).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {seen.stays.length === 0 ? null : (
        <ul className="import-left" aria-label="What stays">
          {seen.stays.map((s) => (
            <li key={s.id}>
              <a
                href={`/p/${encodeURIComponent(s.id)}`}
                onClick={(e) => {
                  e.preventDefault();
                  openPage(s.id);
                }}
              >
                {s.title === "" ? "Untitled" : s.title}
              </a>
              : {whyLabel(s.why)}
            </li>
          ))}
          {seen.stayed > seen.stays.length ? <li>and {(seen.stayed - seen.stays.length).toLocaleString("en-US")} more</li> : null}
        </ul>
      )}
      {canGo(seen) ? <p className="note">Nothing is deleted for good: you can restore it from the trash. Any files it brought still count toward your storage while they're there.</p> : null}
      <p>
        {canGo(seen) ? (
          <button type="button" className="danger" disabled={busy} onClick={() => void run(takeBack)}>
            {busy ? "Moving to the trash…" : "Move to the trash"}
          </button>
        ) : null}{" "}
        <button type="button" className="link" disabled={busy} onClick={() => setSeen(null)}>
          {canGo(seen) ? "Keep the import" : "Close"}
        </button>
      </p>
    </section>
  );
}
