import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, type PageLook, type TrashEffects, type TrashLook } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { useOnline } from "./online.ts";
import { insideWords } from "./trashLines.ts";

/**
 * Deleting pages in the trash for good (docs/design/delete-for-good.md, part 2; decision 0164): one page, or a whole
 * trash. Each asks the server what would go before it can be pressed, and sends back the mark of what was shown, so
 * nothing goes that the person wasn't told of. What this device still has to send goes first: a page moved out of one
 * offline would otherwise be deleted with it.
 */
export type DeletingApi = {
  /** How many of this device's changes wait to be sent, and word of when that may have changed. */
  unsent: () => Promise<number>;
  onChange: (listener: () => void) => () => void;
  /** How many of this device's changes the server has refused, in the "couldn't save" list. */
  refused: () => Promise<number>;
  look: (page: string) => Promise<PageLook>;
  lookAll: (all: "workspace" | "private") => Promise<TrashLook>;
  remove: (page: string, mark: string) => Promise<{ deleted: number }>;
};

/** How long Delete stays off once the counts have changed under it, so a second press can't agree to them unread. */
export const CHANGED_HOLD_MS = 1_500;

const quoted = (title: string) => `“${title}”`;
const statusOf = (error: unknown) => (error as ApiError).status;
const codeOf = (error: unknown) => (error as ApiError).code;
const reasonOf = (error: unknown) => (statusOf(error) === 0 ? "The server can't be reached. Try again once you're online." : `That didn't work: ${(error as Error).message}.`);
const many = (n: number, one: string, more: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : more}`;

/** Resolves once nothing on this device waits to be sent; false if `alive` ended first. */
async function allSent({ unsent, onChange }: DeletingApi, alive: AbortSignal): Promise<boolean> {
  for (;;) {
    let changed = () => {};
    const next = new Promise<void>((resolve) => (changed = resolve));
    // Listening before it counts: a change sent in between is heard.
    const stop = onChange(changed);
    alive.addEventListener("abort", changed, { once: true });
    try {
      if (alive.aborted) return false;
      if ((await unsent()) === 0) return !alive.aborted;
      await next;
    } finally {
      stop();
      alive.removeEventListener("abort", changed);
    }
  }
}

/** What goes and what changes elsewhere, in the person's words. */
function Effects({ first, look, changed, refused }: { first: ReactNode; look: TrashEffects; changed: boolean; refused: boolean }) {
  const { files, breaks, moreBreaks } = look;
  const names = [...breaks.map((title) => quoted(title.trim() === "" ? "Untitled" : title)), ...(moreBreaks > 0 ? [`${moreBreaks.toLocaleString("en-US")} more`] : [])];
  return (
    <>
      {refused ? <p>A change made on this device couldn't be saved, so it isn't counted here. The page list says which.</p> : null}
      {changed ? <p>Something changed since you looked. This is what would go now.</p> : null}
      {first}
      {files === 0 ? null : <p>{files === 1 ? "1 picture or file is also on another page, and stays there. It may be on a page you can't open." : `${files.toLocaleString("en-US")} pictures or files are also on other pages, and stay there. Some may be on pages you can't open.`}</p>}
      {names.length === 0 ? null : (
        <p>
          Columns that link to a database deleted here stop working in {names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`}.
        </p>
      )}
      <p>Anything written offline in {look.pages + look.tables + look.rows === 0 ? "it" : "these pages"} and not sent yet is lost.</p>
      <p>
        <strong>This can't be undone.</strong>
      </p>
    </>
  );
}

type Looked<L> = { at: "saving" } | { at: "looking" } | { at: "ready"; look: L; changed: boolean; refused: boolean } | { at: "failed"; why: string; again: boolean };

/**
 * Sends this device's changes, then asks what would go; again whenever the connection is back or `again` is called.
 * `changed`: it isn't what was shown before. `refused`: one of those changes was refused, so what goes may be more than
 * this device shows.
 */
function useLook<L>(api: DeletingApi, ask: () => Promise<L>, online: boolean) {
  const [state, setState] = useState<Looked<L>>({ at: "saving" });
  const [round, setRound] = useState(0);
  const shown = useRef<string | null>(null);
  const refusedAtFirst = useRef<number | null>(null);
  const latest = useRef({ api, ask });
  latest.current = { api, ask };
  const again = useCallback(() => setRound((n) => n + 1), []);
  useEffect(() => {
    if (!online) return;
    const alive = new AbortController();
    setState({ at: "saving" });
    void (async () => {
      try {
        refusedAtFirst.current ??= await latest.current.api.refused();
        if (!(await allSent(latest.current.api, alive.signal))) return;
        const refused = (await latest.current.api.refused()) > refusedAtFirst.current;
        if (alive.signal.aborted) return;
        setState({ at: "looking" });
        const look = await latest.current.ask();
        if (alive.signal.aborted) return;
        const now = JSON.stringify(look);
        setState({ at: "ready", look, changed: shown.current !== null && shown.current !== now, refused });
        shown.current = now;
      } catch (error) {
        if (alive.signal.aborted) return;
        const gone = codeOf(error) === "restored" ? "It isn't in the trash any more, so nothing was deleted." : codeOf(error) === "missing" ? "It isn't in the workspace any more." : null;
        setState({ at: "failed", why: gone ?? reasonOf(error), again: gone === null });
      }
    })();
    return () => alive.abort();
  }, [online, round]);
  return { state, again };
}

/** Off for a moment after `on` turns true. */
function useHold(on: boolean, round: unknown): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) return setHeld(false);
    setHeld(true);
    const timer = setTimeout(() => setHeld(false), CHANGED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [on, round]);
  return held;
}

const WAITING = { saving: "Saving this device's changes first…", looking: "Counting what would go…" } as const;
const OFFLINE = "You're offline. Deleting for good needs a connection.";

export type DeletePageProps = {
  page: { id: string; title: string };
  api: DeletingApi;
  onClose: () => void;
  /** `here`: this deleted it. Otherwise it had gone, or the person can no longer open it. */
  onDeleted: (here: boolean) => void;
};

/** Asks before one page goes, with everything in it. */
export function DeletePage({ page, api, onClose, onDeleted }: DeletePageProps) {
  const id = useId();
  const online = useOnline();
  const { state, again } = useLook(api, () => api.look(page.id), online);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const pressed = useRef(false);
  const look = state.at === "ready" ? state.look : null;
  const held = useHold(state.at === "ready" && state.changed, state);
  const remove = async () => {
    if (look === null || pressed.current) return;
    pressed.current = true;
    setBusy(true);
    setProblem(null);
    try {
      // Changed here since it was counted, as in another tab: that goes first, and it's counted again.
      if ((await api.unsent()) > 0) return again();
      const { deleted } = await api.remove(page.id, look.mark);
      return onDeleted(deleted > 0);
    } catch (error) {
      if (codeOf(error) === "changed" || codeOf(error) === "restored") again();
      else setProblem(codeOf(error) === "guests" ? `${(error as Error).message.replace(/^./, (c) => c.toUpperCase())}.` : reasonOf(error));
    } finally {
      pressed.current = false;
      setBusy(false);
    }
  };
  // Every button is off while it's deleting, so the keyboard is on none: back to Cancel, not to Delete.
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !busy) cancel.current?.focus();
    was.current = busy;
  }, [busy]);
  const inside = look === null ? null : insideWords(look);
  const one = look !== null && look.pages + look.tables + look.rows === 1;
  return (
    <Dialog className="delete-dialog" role="alertdialog" labelledBy={`${id}-title`} describedBy={`${id}-what`} busy={busy} onClose={onClose}>
      <h2 id={`${id}-title`}>Delete {quoted(page.title)} for good?</h2>
      <div id={`${id}-what`} role="status">
        {!online ? (
          <p>{OFFLINE}</p>
        ) : state.at === "failed" ? (
          <p>{state.why}</p>
        ) : state.at !== "ready" ? (
          <p>{WAITING[state.at]}</p>
        ) : (
          <Effects {...state} first={<p>{inside === null ? "Its comments and history go too." : `${inside} inside it ${one ? "goes" : "go"} too, with ${one ? "its" : "their"} comments and history.`}</p>} />
        )}
      </div>
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      <div className="actions">
        <button type="button" ref={cancel} onClick={onClose} disabled={busy} autoFocus>
          {state.at === "failed" && !state.again ? "Close" : "Cancel"}
        </button>
        {state.at === "failed" ? (
          state.again && online ? (
            <button type="button" onClick={() => again()}>
              Try again
            </button>
          ) : null
        ) : (
          <button type="button" className="danger" disabled={look === null || !online || busy || held} onClick={() => void remove()}>
            {busy ? "Deleting…" : "Delete for good"}
          </button>
        )}
      </div>
    </Dialog>
  );
}

/** What came of emptying a trash. `gone`: lines already gone, or no longer the person's to open. `left`: those that had changed, which stay. */
type Emptied = { done: number; gone: number; of: number; left: string[]; why: string | null };
/** Said of lines that nothing was done to: they weren't there, for this person. */
export const goneWords = (gone: number): string => (gone === 0 ? "" : gone === 1 ? " 1 had already gone, or you can no longer open it." : ` ${gone.toLocaleString("en-US")} had already gone, or you can no longer open them.`);

export type EmptyTrashProps = {
  section: "workspace" | "private";
  api: DeletingApi;
  onClose: () => void;
  /** Called with each page as it goes, so its line does too. */
  onDeleted: (id: string) => void;
  /** None is left: closes it, saying how many this deleted, and how many weren't there. */
  onEmptied: (deleted: number, gone: number) => void;
};

/** Asks before a whole trash goes, for a word typed, then deletes the lines that were counted, one by one. */
export function EmptyTrash({ section, api, onClose, onDeleted, onEmptied }: EmptyTrashProps) {
  const id = useId();
  const online = useOnline();
  const { state, again } = useLook(api, () => api.lookAll(section), online);
  const [typed, setTyped] = useState("");
  const [going, setGoing] = useState<{ done: number; of: number } | null>(null);
  const [ended, setEnded] = useState<Emptied | null>(null);
  const stop = useRef<AbortController | null>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => () => stop.current?.abort(), []);
  useEffect(() => {
    if (ended !== null) close.current?.focus();
  }, [ended]);
  const look = state.at === "ready" ? state.look : null;
  // The word is for what is shown: gone from the screen, it's typed again.
  const shown = look !== null;
  useEffect(() => {
    if (!shown) setTyped("");
  }, [shown]);
  const matches = typed.trim().toLowerCase() === "empty";
  const nothing = look?.lines.length === 0;

  const empty = async (lines: TrashLook["lines"]) => {
    const alive = new AbortController();
    stop.current = alive;
    const of = lines.length;
    const left: string[] = [];
    let done = 0;
    let gone = 0;
    let why: string | null = null;
    setGoing({ done, of });
    for (const line of lines) {
      try {
        // This device may have moved a page out of the next one meanwhile, in another tab.
        if (!(await allSent(api, alive.signal))) break;
        if ((await api.remove(line.id, line.mark)).deleted > 0) done++;
        else gone++;
        onDeleted(line.id);
      } catch (error) {
        if (!["changed", "restored", "guests"].includes(codeOf(error) ?? "")) {
          why = reasonOf(error);
          break;
        }
        left.push(line.title.trim() === "" ? "Untitled" : line.title);
      }
      setGoing({ done, of });
    }
    stop.current = null;
    if (done + gone === of) return onEmptied(done, gone);
    setGoing(null);
    setEnded({ done, gone, of, left, why });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (look === null || nothing || !matches || !online || going !== null) return;
    void empty(look.lines);
  };
  const title = section === "private" ? "Empty your Private trash?" : "Empty the trash?";
  const all = look === null ? null : insideWords(look);
  return (
    <Dialog className="delete-dialog" role="alertdialog" labelledBy={`${id}-title`} describedBy={`${id}-what`} busy={going !== null} onClose={onClose}>
      <h2 id={`${id}-title`}>{title}</h2>
      <div id={`${id}-what`} role="status">
        {ended !== null ? (
          <>
            <p>
              Deleted {ended.done.toLocaleString("en-US")} of {ended.of.toLocaleString("en-US")}.{goneWords(ended.gone)}{ended.why === null ? "" : ` ${ended.why}`}
            </p>
            {ended.left.length === 0 ? null : (
              <>
                <p>{ended.left.length === 1 ? "This one stayed, because it changed or is shared with too many guests:" : "These stayed, because they changed or are shared with too many guests:"}</p>
                <ul>
                  {ended.left.map((name, i) => (
                    <li key={i}>{quoted(name)}</li>
                  ))}
                </ul>
              </>
            )}
          </>
        ) : going !== null ? (
          <p>
            Deleted {going.done.toLocaleString("en-US")} of {going.of.toLocaleString("en-US")}…{online ? "" : " You're offline: the rest go once you're back online."}
          </p>
        ) : !online ? (
          <p>{OFFLINE}</p>
        ) : state.at === "failed" ? (
          <p>{state.why}</p>
        ) : state.at !== "ready" ? (
          <p>{WAITING[state.at]}</p>
        ) : nothing ? (
          <p>There's nothing in it now.</p>
        ) : (
          <>
            {state.look.recent === 0 ? null : (
              <p>
                <strong>{state.look.lines.length === 1 ? "It was put here in the last 7 days." : `${many(state.look.recent, "was", "were")} put here in the last 7 days.`}</strong>
                {section === "private" ? "" : ` Check that nobody still needs ${state.look.lines.length === 1 ? "it" : "them"}.`}
              </p>
            )}
            <Effects {...state} first={<p>{all} would go, with {state.look.pages + state.look.tables + state.look.rows === 1 ? "its" : "their"} comments and history.</p>} />
          </>
        )}
      </div>
      {ended !== null ? (
        <div className="actions">
          <button type="button" ref={close} onClick={onClose}>
            Close
          </button>
        </div>
      ) : going !== null ? (
        <div className="actions">
          <button type="button" onClick={() => stop.current?.abort()} autoFocus>
            Stop
          </button>
        </div>
      ) : (
        <form onSubmit={submit}>
          {look === null || nothing ? null : (
            <label>
              <span>
                Type <strong>empty</strong> to confirm
              </span>
              <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} autoFocus />
            </label>
          )}
          <div className="actions">
            <button type="button" onClick={onClose}>
              {nothing ? "Close" : "Cancel"}
            </button>
            {state.at === "failed" ? (
              online && state.again ? (
                <button type="button" onClick={() => again()}>
                  Try again
                </button>
              ) : null
            ) : nothing ? null : (
              <button type="submit" className="danger" disabled={look === null || !matches || !online}>
                Empty trash
              </button>
            )}
          </div>
        </form>
      )}
    </Dialog>
  );
}
