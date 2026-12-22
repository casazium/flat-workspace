import { MAX_WORKSPACE_NAME, workspaceNameOf } from "@workspace/schema/workspace-name";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Dialog } from "./Dialog.tsx";
import { ApiError, unreachable, type Api, type Joined } from "./api.ts";

/** An id for a new workspace: 128 random bits, as the server asks. */
export function workspaceId(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  return `w_${btoa(String.fromCharCode(...random(new Uint8Array(16)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

export type NewWorkspaceProps = {
  make: Api["makeWorkspace"];
  /**
   * The id of a workspace asked for with no answer. Asking again with it can't make a second one, whatever name is
   * typed by then: the first may have been made. Kept outside, so it outlives the form.
   */
  pending: RefObject<string | null>;
  /** They have never chosen the name others see: it's asked for too. */
  nameless?: boolean;
  made: (workspace: Joined) => void;
  /** The beta terms changed while the app was open: they have to be accepted first. */
  terms: () => void;
  onBusy?: (busy: boolean) => void;
  onClose?: () => void;
};

/** Making a workspace (docs/design/ui-step-4.md, "4b"; decision 0129). It needs the network. */
export function NewWorkspace({ make, pending, nameless = false, made, terms, onBusy, onClose }: NewWorkspaceProps) {
  const [typed, setTyped] = useState("");
  const [person, setPerson] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const hint = useId();
  const field = useRef<HTMLInputElement>(null);
  // An answer that comes once the form has gone (signed out meanwhile) opens nothing; `pending` still holds its id.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const name = workspaceNameOf(typed);
  const ready = name !== null && (!nameless || person.trim() !== "");
  const during = (on: boolean) => {
    setBusy(on);
    onBusy?.(on);
  };
  const submit = async () => {
    if (name === null || !ready || busy) return;
    during(true);
    setProblem(null);
    const id = (pending.current ??= workspaceId());
    try {
      const joined = await make({ id, name, ...(nameless ? { displayName: person.trim() } : {}) });
      if (!live.current) return;
      pending.current = null;
      during(false);
      made(joined);
    } catch (error) {
      if (!live.current) return;
      during(false);
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 428) return terms();
      // Only this says that none was made with the id, or that it's of no more use.
      if (status === 409) pending.current = null;
      setProblem(unreachable(error) ? "Making a workspace needs a connection. Try again once you're online." : `That didn't work: ${(error as Error).message}`);
      field.current?.focus();
    }
  };
  return (
    <form
      className="new-workspace"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p className="hint" id={hint}>
        It starts on the Free plan, and only you are in it until you invite people.
      </p>
      <label>
        <span>Workspace name</span>
        <input ref={field} value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={MAX_WORKSPACE_NAME} autoComplete="off" aria-describedby={hint} readOnly={busy} autoFocus={onClose !== undefined} />
      </label>
      {nameless ? (
        <label>
          <span>Your name, as others will see it</span>
          <input value={person} onChange={(e) => setPerson(e.target.value)} maxLength={100} autoComplete="name" readOnly={busy} />
        </label>
      ) : null}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={!ready || busy}>
          {busy ? "Making it…" : "Make the workspace"}
        </button>
        {onClose === undefined ? null : (
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** The same, over the page. */
export function NewWorkspaceDialog(props: Omit<NewWorkspaceProps, "onClose"> & { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog className="move-dialog" labelledBy="new-workspace-heading" busy={busy} onClose={props.onClose}>
      <h2 id="new-workspace-heading">New workspace</h2>
      <NewWorkspace
        {...props}
        onBusy={(on) => {
          setBusy(on);
          props.onBusy?.(on);
        }}
      />
    </Dialog>
  );
}
