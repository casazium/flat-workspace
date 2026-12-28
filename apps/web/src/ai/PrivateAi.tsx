import { useId, useState } from "react";
import type { AiStatus } from "../workspace/api.ts";

export type PrivateAiProps = {
  /** What the server last said of AI here; null until it has. */
  status: AiStatus | null;
  allow: (allowed: boolean) => Promise<void>;
};

/** Each person's own choice (decision 0177): whether AI that runs where the admins chose may use their Private pages. */
export function PrivateAi({ status, allow }: PrivateAiProps) {
  const id = useId();
  /** What was just asked for, shown until the server has answered. */
  const [asked, setAsked] = useState<boolean | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  if (status?.privateAsked !== true) return null;
  const change = (allowed: boolean) => {
    // Not disabled meanwhile, which would take the keyboard away from it.
    if (asked !== null) return;
    setAsked(allowed);
    setProblem(null);
    allow(allowed).then(
      () => setAsked(null),
      (e: unknown) => {
        setAsked(null);
        // Without an answer it may have been saved all the same: the status is asked for again, and the switch shows it.
        if ((e as { status?: number }).status === 0) return setProblem("The server didn't answer, so this may not have been saved. Look here again once you're online.");
        setProblem(`${allowed ? "AI may not use your Private pages yet" : "AI may still use your Private pages"}: ${(e as Error).message}`);
      },
    );
  };
  return (
    <section className="members ai" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Your Private pages</h2>
      <label className="switch">
        <input type="checkbox" aria-describedby={`${id}-hint`} aria-busy={asked !== null} checked={asked ?? status.privateAllowed} onChange={(e) => change(e.target.checked)} />
        Allow AI on my Private pages
      </label>
      <p className="hint" id={`${id}-hint`}>
        The workspace's admins chose where AI requests go, so they could read what's sent. Allowed, chat can read and make Private pages for you, and Ask AI works on them.
      </p>
      <p className="hint">
        This choice is yours alone, for this workspace. Turned off, neither can open them any more; tools you connected yourself aren't affected. A chat you have open still sends its earlier messages with your next question, so start a new chat to leave those out.
      </p>
      {/* Always here, so that a screen reader hears what is put in it. */}
      <p role="status">{asked === null ? "" : "Saving…"}</p>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

/** Settings' AI screen for a member: where requests go, and their own choice. Owners and admins have AiScreen. */
export function MemberAi({ status, allow }: PrivateAiProps) {
  return (
    <>
      <section className="members ai" aria-labelledby="ai-heading">
        <h1 id="ai-heading">AI</h1>
        {status === null ? (
          <p className="hint">What AI may do for you shows here once this device reaches the server.</p>
        ) : (
          <>
            <p>{status.available ? `${status.where}.` : "AI isn't available in this workspace right now."} The workspace's owners and admins manage it.</p>
            {status.privateAsked ? null : status.available ? <p className="hint">With managed AI there's nothing to choose: chat can use your Private pages when it answers you.</p> : null}
          </>
        )}
      </section>
      <PrivateAi status={status} allow={allow} />
    </>
  );
}
