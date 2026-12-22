import { useState, type FormEvent, type ReactNode } from "react";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { TermsCheckbox } from "./TermsCheckbox.tsx";
import { Brand } from "../ui/Brand.tsx";

export type TermsGateProps = {
  email: string;
  accept: (version: string) => Promise<unknown>;
  /** After the terms are accepted: the workspace loads. */
  accepted: () => void;
  signOut: () => void;
  /** Shown below, such as deleting the account, for someone who won't accept. */
  children?: ReactNode;
};

/**
 * Before a workspace opens, for someone who hasn't accepted the beta terms in force: everyone who joined before the
 * terms existed, and everyone once a new version replaces them (decision 0107).
 */
export function TermsGate({ email, accept, accepted, signOut, children }: TermsGateProps) {
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!agreed) return setError("To continue, agree to the beta terms and privacy notice.");
    setBusy(true);
    setError(null);
    try {
      await accept(TERMS_VERSION);
      accepted();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <main className="page narrow">
      <Brand />
      <h1>Before you continue</h1>
      <p>
        Decklepad's private beta has terms and a privacy notice. Please read them and agree to keep using your workspace as <strong>{email}</strong>.
      </p>
      <form onSubmit={submit}>
        <TermsCheckbox checked={agreed} onChange={setAgreed} />
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Continue"}
        </button>
        {error === null ? null : (
          <p className="problem" role="alert">
            {error}
          </p>
        )}
      </form>
      <p>
        <button type="button" className="link" onClick={signOut} disabled={busy}>
          Sign out
        </button>
      </p>
      {children}
    </main>
  );
}
