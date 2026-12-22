import { MAX_WORKSPACE_NAME, workspaceNameOf } from "@workspace/schema/workspace-name";
import { useId, useState, type RefObject } from "react";
import { Dialog } from "./Dialog.tsx";
import { ApiError, type Api, type Joined } from "./api.ts";

/** A request that got no answer: asked again with the same id, it can't make a second workspace. */
export type PendingWorkspace = { id: string; name: string };

/** An id for a new workspace: 128 random bits, as the server asks. */
export function workspaceId(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  return `w_${btoa(String.fromCharCode(...random(new Uint8Array(16)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

export type NewWorkspaceProps = {
  make: Api["makeWorkspace"];
  /** Kept outside, so closing the form and opening it again asks for the same workspace. */
  pending: RefObject<PendingWorkspace | null>;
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
    if (pending.current?.name !== name) pending.current = { id: workspaceId(), name };
    try {
      const joined = await make({ id: pending.current.id, name, ...(nameless ? { displayName: person.trim() } : {}) });
      pending.current = null;
      during(false);
      made(joined);
    } catch (error) {
      during(false);
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 428) return terms();
      // Refused, nothing was made. Without an answer, or with a failure's, it may have been.
      if (status >= 400 && status < 500) pending.current = null;
      setProblem(status === 0 ? "Making a workspace needs a connection. Try again once you're online." : `That didn't work: ${(error as Error).message}`);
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
        <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={MAX_WORKSPACE_NAME} autoComplete="off" aria-describedby={hint} disabled={busy} autoFocus={onClose !== undefined} />
      </label>
      {nameless ? (
        <label>
          <span>Your name, as others will see it</span>
          <input value={person} onChange={(e) => setPerson(e.target.value)} maxLength={100} autoComplete="name" disabled={busy} />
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
export function NewWorkspaceDialog(props: Omit<NewWorkspaceProps, "onBusy" | "onClose"> & { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog className="move-dialog" labelledBy="new-workspace-heading" busy={busy} onClose={props.onClose}>
      <h2 id="new-workspace-heading">New workspace</h2>
      <NewWorkspace {...props} onBusy={setBusy} />
    </Dialog>
  );
}
