import { useEffect, useState, type FormEvent } from "react";
import { ApiError, type Account, type Api, type Joined } from "./api.ts";
import { SignIn } from "./SignIn.tsx";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { TermsCheckbox } from "../legal/TermsCheckbox.tsx";
import { Brand } from "../ui/Brand.tsx";

/**
 * Joining by invite link: /invite#<secret> (M2 PR 5b; docs/design/m2-sync.md, "Accounts and tokens"). The secret stays
 * in the fragment, which browsers never send to a server or put in a Referer, and is posted once, to start the
 * redemption. Then the person signs in with an emailed code (a new address gets an account only during a redemption),
 * chooses the name others see if they have none yet, and joins.
 *
 * Signing in with Google leaves the page; Google sends the person back to /invite?resume (M2 PR 7). The fragment is
 * gone by then, but the redemption is held by the server against this browser, so `resume` picks it up from there.
 */
export type InvitePageProps = {
  api: Pick<Api, "startInvite" | "pendingInvite" | "account" | "requestCode" | "signIn" | "signOut" | "redeemInvite" | "signInMethods" | "googleUrl">;
  secret: string;
  onJoined: (workspaceId: string) => void;
  /** Back from Google: continue the redemption this browser started. */
  resume?: boolean;
  /** The code Google sign-in came back with, if it failed. */
  returned?: string | null;
  go?: (url: string) => void;
};

type Step =
  | { kind: "starting" }
  | { kind: "refused"; message: string }
  | { kind: "sign-in"; invite: Joined }
  /** `switchable`: they were signed in before opening the link, so they may want another address. */
  | { kind: "confirm"; invite: Joined; account: Account; switchable: boolean };

const EXPIRED = "This invite link has expired or was already used. Ask for a new one.";

/** The words for a refused start or redemption. */
export function inviteProblem(error: unknown): string {
  if (error instanceof ApiError && error.status === 403) return EXPIRED;
  if (error instanceof ApiError && error.status === 0) return "Can't reach the server. Check your connection and open the link again.";
  return (error as Error).message;
}

/** The server's 428: the account hasn't accepted the beta terms in force (decision 0107). */
const termsWanted = (e: unknown) => e instanceof ApiError && e.status === 428;

/** Said when the invite's joining window has closed: open the link again for a new one. */
export const WINDOW_CLOSED = "This invite has run out in this browser, so no code would be sent. Open the invite link again, then ask for a code.";

/**
 * Before a code is mailed to a new address: is this browser's joining window still open? Opening the invite link gives
 * one for 30 minutes. Once it has closed the server mails nothing and answers as if it had, so as not to say which
 * addresses have accounts; asking here, where the person has shown they hold the invite, says nothing about accounts.
 * A server that can't be reached is left to the code request itself to report.
 */
export async function openWindow(api: Pick<Api, "pendingInvite">): Promise<void> {
  try {
    await api.pendingInvite();
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) throw new Error(WINDOW_CLOSED);
  }
}

export function InvitePage({ api, secret, onJoined, resume = false, returned = null, go }: InvitePageProps) {
  const [step, setStep] = useState<Step>({ kind: "starting" });
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [agreed, setAgreed] = useState(false);

  // The signed-in account, if any, decides what comes next.
  async function next(invite: Joined, justSignedIn: boolean): Promise<Step | null> {
    let account: Account;
    try {
      account = await api.account();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return { kind: "sign-in", invite };
      throw e;
    }
    // Someone who has just proved their address, already has a name and has accepted the terms in force has nothing
    // left to choose (decision 0107).
    if (justSignedIn && account.user.name !== null && account.termsAccepted !== false) {
      try {
        await join(undefined);
      } catch (e) {
        // The server wants the terms after all (a new version since the account was read): ask for them.
        if (!termsWanted(e)) throw e;
        return { kind: "confirm", invite, account: { ...account, termsAccepted: false }, switchable: false };
      }
      return null;
    }
    return { kind: "confirm", invite, account, switchable: !justSignedIn };
  }

  async function join(chosen: string | undefined, terms?: string) {
    const joined = await api.redeemInvite(chosen, terms);
    onJoined(joined.workspace.id);
  }

  useEffect(() => {
    if (secret === "" && !resume) return;
    let live = true;
    // Back from Google, the person has just signed in, unless Google sign-in failed.
    (resume ? api.pendingInvite() : api.startInvite(secret))
      .then((invite) => next(invite, resume && returned === null))
      .then((s) => live && s !== null && setStep(s))
      .catch((e: unknown) => live && setStep({ kind: "refused", message: inviteProblem(e) }));
    return () => {
      live = false;
    };
    // Started once per link; `api` doesn't change while the page is open.
  }, [secret, resume]);

  if (secret === "" && !resume) {
    return (
      <main className="page narrow">
        <Brand />
        <h1>Invite link incomplete</h1>
        <p>This link is missing its code. Open the full link from your invitation.</p>
      </main>
    );
  }
  if (step.kind === "starting") return (
      <main className="page narrow">
        <Brand />
        <p role="status">Checking the invite…</p>
      </main>
    );
  if (step.kind === "refused") {
    return (
      <main className="page narrow">
        <Brand />
        <h1>Can't use this invite</h1>
        <p className="problem" role="alert">
          {step.message}
        </p>
      </main>
    );
  }
  if (step.kind === "sign-in") {
    const { invite } = step;
    return (
      <SignIn
        api={api}
        title={`Join ${invite.workspace.name}`}
        next="invite"
        returned={returned}
        {...(go === undefined ? {} : { go })}
        intro={<p>Enter your email address, and we'll send you a code to sign in with. Your account is made when you join.</p>}
        beforeCode={() => openWindow(api)}
        noCodeHint="Nothing after a minute? Look in your spam folder, then send a new code."

        onSignedIn={() => {
          next(invite, true)
            .then((s) => s !== null && setStep(s))
            .catch((e: unknown) => setStep({ kind: "refused", message: inviteProblem(e) }));
        }}
      />
    );
  }

  const { invite, account, switchable } = step;
  const needsName = account.user.name === null;
  const needsTerms = account.termsAccepted === false;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (needsName && name.trim() === "") return setError("Enter the name others will see.");
    if (needsTerms && !agreed) return setError("To join, agree to the beta terms and privacy notice.");
    setBusy(true);
    setError(null);
    try {
      await join(needsName ? name.trim() : undefined, needsTerms ? TERMS_VERSION : undefined);
    } catch (e) {
      // Asked for the terms after the account was read: show the box (decision 0107).
      if (termsWanted(e)) setStep({ kind: "confirm", invite, account: { ...account, termsAccepted: false }, switchable });
      setError(termsWanted(e) ? "To join, agree to the beta terms and privacy notice." : inviteProblem(e));
      setBusy(false);
    }
  }
  async function switchAccount() {
    setError(null);
    try {
      await api.signOut();
      setStep({ kind: "sign-in", invite });
    } catch (e) {
      setError(inviteProblem(e));
    }
  }

  return (
    <main className="page narrow">
      <Brand />
      <h1>Join {invite.workspace.name}</h1>
      <p>
        Joining as <strong>{account.user.email}</strong>.
      </p>
      <form onSubmit={submit}>
        {needsName ? (
          <label>
            Your name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus autoComplete="name" />
          </label>
        ) : null}
        {needsTerms ? <TermsCheckbox checked={agreed} onChange={setAgreed} /> : null}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Joining…" : "Join"}
        </button>
        {error === null ? null : (
          <p className="problem" role="alert">
            {error}
          </p>
        )}
      </form>
      {switchable ? (
        <p>
          <button type="button" className="link" onClick={switchAccount} disabled={busy}>
            Use a different address
          </button>
        </p>
      ) : null}
    </main>
  );
}
