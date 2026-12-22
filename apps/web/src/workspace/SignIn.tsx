import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { LegalLinks } from "../legal/LegalPage.tsx";
import { ApiError, CODE_DIGITS, type Api, type GoogleNext, type SignInMethods } from "./api.ts";
import { Brand } from "../ui/Brand.tsx";

/**
 * Sign-in by emailed code (M2 PR 5b; decision 0018): an address, then the code mailed to it. The server answers a code
 * request the same way whether or not the address has an account, so this screen can't tell either; a code only ever
 * arrives for an account or during an invite. Or with Google, when the server offers it (M2 PR 7): the page goes to
 * Google and comes back to `next`, with `?error=<code>` if it didn't work, which arrives here as `returned`.
 */
export type SignInProps = {
  api: Pick<Api, "requestCode" | "signIn" | "signInMethods" | "googleUrl">;
  title: string;
  intro?: ReactNode;
  onSignedIn: () => void;
  /** Where Google sends the person back to. */
  next: GoogleNext;
  /** The error Google sign-in came back with, if it did. */
  returned?: string | null;
  /** Leaves for Google; tests replace it. */
  go?: (url: string) => void;
  /**
   * Runs before each code request and refuses it by throwing. The invite page checks its joining window here: the
   * server mails nothing to a new address once the window has closed, and says nothing either, by design.
   */
  beforeCode?: () => Promise<void>;
  /** What to say when no code arrives; the default suits signing in to an account. */
  noCodeHint?: ReactNode;
};

/** The words for a Google sign-in that came back refused, by the code the server sent. */
export function googleProblem(code: string): string {
  if (code === "invite_required") return "There's no account for that Google address. Open the invite link you were sent, or sign in with the address you were invited with.";
  if (code === "account_not_linked") return "Google hasn't verified that address, so it can't sign in to the account that has it. Sign in with an emailed code instead.";
  if (code === "access_denied") return "Google sign-in was cancelled.";
  if (code === "state_mismatch" || code === "state_not_found") return "Google sign-in took too long, or was finished in another tab. Try again.";
  return "Google sign-in didn't work. Try again, or sign in with an emailed code.";
}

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

const NO_CODE_HINT = "Nothing after a minute? Look in your spam folder. If you're new here, open the invite link you were sent, and ask for a code from there.";

export function SignIn({ api, title, intro, onSignedIn, next, returned = null, go = (url) => location.assign(url), beforeCode, noCodeHint = NO_CODE_HINT }: SignInProps) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(returned === null ? null : googleProblem(returned));
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Until the server says, offer codes only: they are always there in development, and a 503 explains itself.
  const [methods, setMethods] = useState<SignInMethods>({ code: true, google: false });

  useEffect(() => {
    let live = true;
    api.signInMethods().then(
      (found) => live && setMethods(found),
      () => {},
    );
    return () => {
      live = false;
    };
    // Asked once; `api` doesn't change while the screen is open.
  }, []);

  function withGoogle() {
    void run(async () => {
      go(await api.googleUrl(next));
    });
  }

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
      await beforeCode?.();
      await api.requestCode(address);
      setEmail(address);
      setCode("");
      setStep("code");
    });
  }

  function resend() {
    void run(async () => {
      await beforeCode?.();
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
        <Brand />
        <h1>{title}</h1>
        {intro}
        {methods.google ? (
          <p>
            <button type="button" className={methods.code ? "google secondary" : "google primary"} onClick={withGoogle} disabled={busy}>
              Continue with Google
            </button>
          </p>
        ) : null}
        {methods.google && !methods.code ? problem : null}
        {!methods.code && methods.google ? null : (
        <form onSubmit={sendCode} noValidate>
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={320} autoFocus autoComplete="email" />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Sending…" : "Send code"}
          </button>
          {problem}
        </form>
        )}
        <LegalLinks />
      </main>
    );
  }
  return (
    <main className="page narrow">
      <Brand />
      <h1>{title}</h1>
      <p>
        If <strong>{email}</strong> can sign in here, a code of {CODE_DIGITS} digits is on its way to it. It works once, for a few minutes.
      </p>
      <form onSubmit={submitCode}>
        <label>
          Sign-in code
          <input value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} inputMode="numeric" autoFocus autoComplete="one-time-code" />
        </label>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        {problem}
        {notice === null ? null : <p role="status">{notice}</p>}
      </form>
      <p className="hint">{noCodeHint}</p>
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
