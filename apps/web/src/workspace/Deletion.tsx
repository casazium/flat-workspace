import { sameWorkspaceName } from "@workspace/schema/workspace-name";
import { useEffect, useRef, useState } from "react";
import { ApiError, type AccountDeletion } from "./api.ts";

/**
 * Deleting a workspace and an account (M7 PR 4; docs/design/m7-beta.md, "Deleting a workspace and an account";
 * decision 0092). Both need the network, and both say what happens and what stays in backups before anything goes.
 */

/** What backups keep after a deletion, as the privacy notice at /privacy says (decision 0107). */
export const BACKUP_TEXT = "Backups keep deleted data for up to 35 days, then it's gone from them too.";

const message = (e: unknown) => ((e as { status?: number }).status === 0 ? "That needs a connection. Try again once you're online." : `That didn't work: ${(e as Error).message}`);

export type DeleteWorkspaceProps = {
  workspaceName: string;
  /** Deletes the workspace in use, with the name typed to confirm it. */
  remove: (name: string) => Promise<void>;
};

/** For owners, under the plan: deleting the workspace after typing its name. */
export function DeleteWorkspace({ workspaceName, remove }: DeleteWorkspaceProps) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const matches = sameWorkspaceName(typed, workspaceName);

  if (done) {
    return (
      <section className="members deletion" aria-labelledby="delete-workspace-heading">
        <h2 id="delete-workspace-heading">Delete this workspace</h2>
        <p role="status">{workspaceName} is deleted. Its pages are leaving everyone's devices now.</p>
      </section>
    );
  }
  return (
    <section className="members deletion" aria-labelledby="delete-workspace-heading">
      <h2 id="delete-workspace-heading">Delete this workspace</h2>
      {!open ? (
        <button type="button" className="risky" onClick={() => setOpen(true)}>
          Delete {workspaceName}…
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!matches || busy) return;
            setBusy(true);
            setProblem(null);
            remove(typed).then(
              () => setDone(true),
              (error: unknown) => {
                setBusy(false);
                setProblem(message(error));
              },
            );
          }}
        >
          <p>
            Everyone in {workspaceName} loses it at once, and its pages leave every device. A paid plan is cancelled now, with no refund, and managed AI not yet billed goes on a final invoice. After 30 days
            everything in it is deleted for good; until then, write to us to undo it.
          </p>
          <p className="hint">{BACKUP_TEXT}</p>
          <label>
            <span>
              Type <strong>{workspaceName}</strong> to confirm
            </span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} disabled={busy} autoFocus />
          </label>
          <button type="submit" className="danger" disabled={!matches || busy}>
            {busy ? "Deleting…" : "Delete the workspace"}
          </button>
          <button type="button" disabled={busy} onClick={() => (setOpen(false), setTyped(""), setProblem(null))}>
            Cancel
          </button>
        </form>
      )}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

export type DeleteAccountProps = {
  /** What deleting would do, and whether a fresh sign-in is needed. */
  plan: () => Promise<AccountDeletion>;
  remove: () => Promise<void>;
  /** The account's address, for the code. */
  email: () => Promise<string>;
  requestCode: (email: string) => Promise<void>;
  signIn: (email: string, code: string) => Promise<void>;
  /** Clears the device once the account is gone, as signing out does. */
  done: () => Promise<void>;
  /** How many changes on this device are still waiting to upload: they go with the account. */
  unsent?: () => Promise<number>;
};

type Step = { at: "closed" } | { at: "confirm" } | { at: "code"; email: string } | { at: "deleting" };

/** On the device screen: deleting the account, after a fresh sign-in code. */
export function DeleteAccount({ plan, remove, email, requestCode, signIn, done, unsent }: DeleteAccountProps) {
  const [step, setStep] = useState<Step>({ at: "closed" });
  const [view, setView] = useState<AccountDeletion | null>(null);
  const [waiting, setWaiting] = useState(0);
  const [loads, setLoads] = useState(0);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A new function each render, so it's read from here rather than reloading the plan on every render.
  const unsentNow = useRef(unsent);
  unsentNow.current = unsent;

  useEffect(() => {
    if (step.at !== "confirm") return;
    let live = true;
    plan().then(
      (v) => live && setView(v),
      (e: unknown) => live && setProblem(message(e)),
    );
    // Not knowing what's waiting doesn't stop the deletion: it only goes unmentioned.
    void unsentNow.current?.().then(
      (n) => live && setWaiting(n),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [step.at, plan, loads]);

  const close = () => (setStep({ at: "closed" }), setView(null), setCode(""), setProblem(null));

  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    work().then(
      () => setBusy(false),
      (e: unknown) => {
        setBusy(false);
        setProblem(message(e));
      },
    );
  };

  // Deleting, or a code first when the sign-in is too old: the server says which.
  const attempt = async () => {
    setStep({ at: "deleting" });
    try {
      await remove();
    } catch (e) {
      try {
        if (!(e instanceof ApiError && e.code === "sign_in_again")) throw e;
        const address = await email();
        await requestCode(address);
        setStep({ at: "code", email: address });
        return;
      } catch (failed) {
        setStep({ at: "confirm" });
        throw failed;
      }
    }
    // The account is gone: clearing the device is all that's left, and it never comes back to this screen.
    await done();
  };

  return (
    <section className="members deletion" aria-labelledby="delete-account-heading">
      <h2 id="delete-account-heading">Delete your account</h2>
      {step.at === "closed" ? (
        <button type="button" className="risky" onClick={() => setStep({ at: "confirm" })}>
          Delete your account…
        </button>
      ) : step.at === "code" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || code.trim() === "") return;
            run(async () => {
              await signIn(step.email, code.trim());
              setCode("");
              await attempt();
            });
          }}
        >
          <p role="status">We sent a code to {step.email}. Enter it to delete your account.</p>
          <label>
            Code
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" disabled={busy} autoFocus />
          </label>
          <button type="submit" className="danger" disabled={busy || code.trim() === ""}>
            Delete your account
          </button>
          <button type="button" disabled={busy} onClick={() => run(() => requestCode(step.email))}>
            Send a new code
          </button>
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
        </form>
      ) : view === null ? (
        <>
          {problem === null ? <p className="hint">Loading…</p> : <button type="button" onClick={() => (setProblem(null), setLoads((n) => n + 1))}>Try again</button>}
          <button type="button" onClick={close}>
            Cancel
          </button>
        </>
      ) : view.blockers.length > 0 ? (
        <>
          <p>
            You're the only owner of {listText(view.blockers.map((w) => w.name))}, and others are in {view.blockers.length === 1 ? "it" : "them"}. Make someone else an owner first, or remove everyone else.
          </p>
          <button type="button" onClick={close}>
            Close
          </button>
        </>
      ) : (
        <>
          <p role="status">
            Your account, your Private pages and your settings are deleted at once, and this can't be undone. What you wrote in workspaces stays, credited to "a deleted account". Your read-only links pass to
            an owner or an admin, or stop working where there's neither.
          </p>
          {view.deletes.length === 0 ? null : (
            <p>
              You're the only one left in {listText(view.deletes.map((w) => w.name))}, so {view.deletes.length === 1 ? "it is" : "they are"} deleted too: a paid plan is cancelled now, with no refund, and
              managed AI not yet billed goes on a final invoice.
            </p>
          )}
          {waiting === 0 ? null : (
            <p className="problem">
              {waiting === 1 ? "1 change on this device hasn't" : `${waiting} changes on this device haven't`} uploaded yet, and {waiting === 1 ? "it goes" : "they go"} with your account.
            </p>
          )}
          {view.signInNeeded ? <p className="hint">We'll send a code to your email to make sure it's you.</p> : null}
          <p className="hint">{BACKUP_TEXT}</p>
          <button type="button" className="danger" disabled={busy || step.at === "deleting"} onClick={() => run(attempt)}>
            {step.at === "deleting" ? "Deleting…" : "Delete your account"}
          </button>
          <button type="button" disabled={busy || step.at === "deleting"} onClick={close}>
            Cancel
          </button>
        </>
      )}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

/** Names as a list in a sentence: "A", "A and B", "A, B and C". */
export function listText(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
