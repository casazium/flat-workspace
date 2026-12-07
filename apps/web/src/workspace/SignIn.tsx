import { useState, type FormEvent, type ReactNode } from "react";
import { ApiError, CODE_DIGITS, type Api } from "./api.ts";

/**
 * Sign-in by emailed code (M2 PR 5b; decision 0018): an address, then the code mailed to it. The server answers a code
 * request the same way whether or not the address has an account, so this screen can't tell either; a code only ever
 * arrives for an account or during an invite.
 */
export type SignInProps = { api: Pick<Api, "requestCode" | "signIn">; title: string; intro?: ReactNode; onSignedIn: () => void };

/** The words for a refused code or code request; the server's own message when it has a better one. */
export function codeProblem(error: unknown): string {
  if (!(error instanceof ApiError)) return (error as Error).message;
  if (error.status === 0) return "Can't reach the server. Check your connection and try again.";
  if (error.code === "INVALID_OTP") return "That code isn't right. Check the email and try again.";
  if (error.code === "OTP_EXPIRED" || error.code === "TOO_MANY_ATTEMPTS") return "That code has expired or was tried too many times. Send a new one.";
  // The rest, rate limits included, come with a message meant for people.
  return error.message;
}

/** Spaces and dashes are dropped, so a code pasted as "1234 5678" or "1234-5678" works. */
export const cleanCode = (code: string): string => code.replace(/[\s-]/g, "");

export function SignIn({ api, title, intro, onSignedIn }: SignInProps) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (e) {
      setError(codeProblem(e));
    } finally {
      setBusy(false);
    }
  }

  function sendCode(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) return setError("Enter your email address.");
    void run(async () => {
      await api.requestCode(address);
      setEmail(address);
      setCode("");
      setStep("code");
    });
  }

  function resend() {
    void run(async () => {
      await api.requestCode(email);
      setCode("");
      setNotice("A new code is on its way.");
    });
  }

  function submitCode(event: FormEvent) {
    event.preventDefault();
    const digits = cleanCode(code);
    if (!new RegExp(`^\\d{${CODE_DIGITS}}$`).test(digits)) return setError(`Enter the ${CODE_DIGITS}-digit code from the email.`);
    void run(async () => {
      await api.signIn(email, digits);
      onSignedIn();
    });
  }

  const problem =
    error === null ? null : (
      <p className="problem" role="alert">
        {error}
      </p>
    );

  if (step === "email") {
    return (
      <main className="page narrow">
        <h1>{title}</h1>
        {intro}
        <form onSubmit={sendCode} noValidate>
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={320} autoFocus autoComplete="email" />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? "Sending…" : "Send code"}
          </button>
          {problem}
        </form>
      </main>
    );
  }
  return (
    <main className="page narrow">
      <h1>{title}</h1>
      <p>
        If <strong>{email}</strong> can sign in here, a {CODE_DIGITS}-digit code is on its way to it. It works once, for a few minutes.
      </p>
      <form onSubmit={submitCode}>
        <label>
          Sign-in code
          <input value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} inputMode="numeric" autoFocus autoComplete="one-time-code" />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        {problem}
        {notice === null ? null : <p role="status">{notice}</p>}
      </form>
      <p>
        <button type="button" className="link" onClick={resend} disabled={busy}>
          Send a new code
        </button>{" "}
        <button
          type="button"
          className="link"
          onClick={() => {
            setError(null);
            setNotice(null);
            setStep("email");
          }}
        >
          Use a different address
        </button>
      </p>
    </main>
  );
}
