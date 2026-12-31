import { useRef, useState } from "react";
import { ImportError, type Imports, type JobView, type StartBody, type StartChoices } from "./client.ts";
import { initialChoices, messageOf, startBody } from "./model.ts";

type Held = { id: string; choices: StartChoices; beside: readonly string[] };
type Unsent = { id: string; body: StartBody; beside: readonly string[] };
type Saving = { id: string; state: "saving" | "saved" } | { id: string; state: "lost"; problem: string; refused: boolean };

/**
 * What the member chooses before an import starts, saved on the server as it's chosen (decision 0198), so closing the
 * tab loses none of it. One save at a time, the newest choices next, so an older one never lands last. A save that fails
 * is said, and takes nothing away: starting the import sends every choice with it. `refused` is told when the server
 * won't have them, as when the import was started or cancelled somewhere else.
 */
export function useChoices(imports: Pick<Imports, "choose">, job: JobView | null, refused: (id: string) => void) {
  const [held, setHeld] = useState<Held | null>(null);
  const [saving, setSaving] = useState<Saving | null>(null);
  /** The newest choices not yet sent, and whether a save is on its way. */
  const queue = useRef<{ next: Unsent | null; busy: boolean }>({ next: null, busy: false });
  const databases = job?.preview?.databases ?? [];
  const now: Held = job !== null && held?.id === job.id ? held : { id: job?.id ?? "", choices: initialChoices(databases, job?.draft ?? null), beside: job?.draft?.beside ?? [] };

  const save = async (choices: Held) => {
    const next: Unsent = { id: choices.id, body: startBody(databases, choices.choices), beside: choices.beside };
    queue.current.next = next;
    setSaving({ id: next.id, state: "saving" });
    if (queue.current.busy) return;
    queue.current.busy = true;
    for (let sent: Unsent | null = next; sent !== null; sent = queue.current.next) {
      queue.current.next = null;
      const { id } = sent;
      let after: Saving = { id, state: "saved" };
      try {
        await imports.choose(id, sent.body, sent.beside);
      } catch (error) {
        const final = error instanceof ImportError && error.status >= 400 && error.status < 500;
        after = { id, state: "lost", problem: messageOf(error), refused: final };
        if (final) refused(id);
      }
      // With newer choices waiting, nothing is settled yet.
      if (queue.current.next === null) setSaving(after);
    }
    queue.current.busy = false;
  };
  const change = (next: Held) => (setHeld(next), void save(next));

  const state = saving !== null && saving.id === now.id ? saving : null;
  const note =
    state === null ? null : state.state !== "lost" ? (
      <p className="note" role="status" data-testid="import-saved">
        {state.state === "saved" ? "Your choices are saved." : "Saving your choices…"}
      </p>
    ) : (
      <p className="problem" role="alert">
        Your choices couldn't be saved ({state.problem.replace(/\.$/, "")}). {state.refused ? "" : "They count if you start the import now, but closing this tab loses them. "}
        <button type="button" className="link" onClick={() => void save(now)}>
          Try again
        </button>
      </p>
    );
  return {
    choices: now.choices,
    beside: now.beside,
    set: (id: string, to: (c: StartChoices[string]) => StartChoices[string]) => change({ ...now, choices: { ...now.choices, [id]: to(now.choices[id]!) } }),
    setBeside: (beside: readonly string[]) => change({ ...now, beside }),
    note,
  };
}
