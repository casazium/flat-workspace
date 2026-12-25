import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Activity, ActivityAction, ActivityWho } from "../workspace/api.ts";

/**
 * The activity list (docs/design/m6-ai-mcp.md, "Agent edits"; M6 PR 4b), on the Tokens screen: what agents did through
 * a token, a connected app or chat, other than page text, which page history keeps. A person sees their own; owners
 * and admins can see everyone's. The server never names a page the person looking can't see. Kept 90 days.
 */
export type AgentActivityProps = {
  activity: (who: ActivityWho, cursor: string | null) => Promise<Activity>;
  /** Whether the person may see everyone's: owners and admins. */
  everyone: boolean;
};

const DID: Readonly<Record<ActivityAction["action"], string>> = {
  create_page: "Made a page",
  create_database: "Made a database",
  rename_page: "Renamed a page",
  move_page: "Moved a page",
  trash_page: "Moved a page to the trash",
  create_row: "Added a row",
  update_row: "Changed a row",
  trash_row: "Moved a row to the trash",
};

/** A moment as the person reads it, to the minute. */
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function what(a: ActivityAction): string {
  if (a.page !== null) return `“${a.page.title === "" ? "Untitled" : a.page.title}”${a.page.trashed ? " (in the trash)" : ""}`;
  return a.pageMissing === "hidden" ? "a page you can't open" : "a page since deleted";
}

export function AgentActivity({ activity, everyone }: AgentActivityProps) {
  const [chosen, setWho] = useState<ActivityWho>("mine");
  // Someone no longer an owner or admin is back to their own, with no way left to choose.
  const who: ActivityWho = everyone ? chosen : "mine";
  const [items, setItems] = useState<ActivityAction[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Asking again from the start: what an agent did since the list was drawn.
  const [round, setRound] = useState(0);
  // Which list an answer is for: one that arrives after a switch to the other is dropped.
  const asked = useRef(0);
  // After "Show more", the focus goes to the first item it added, as the button may be gone with nothing more to show.
  const list = useRef<HTMLUListElement>(null);
  const focusAt = useRef<number | null>(null);
  // A layout effect, so the focus moves in the same commit as the items are drawn.
  useLayoutEffect(() => {
    if (focusAt.current === null || items === null) return;
    (list.current?.children[focusAt.current] as HTMLElement | undefined)?.focus();
    focusAt.current = null;
  }, [items]);

  const failed = (e: unknown) =>
    setProblem((e as { status?: number }).status === 0 ? "Seeing what AI tools did needs a connection. Try again once you're online." : `Seeing what AI tools did didn't work: ${(e as Error).message}`);

  useEffect(() => {
    const ask = ++asked.current;
    setItems(null);
    setNext(null);
    setProblem(null);
    activity(who, null).then(
      (a) => {
        if (ask !== asked.current) return;
        setItems(a.actions);
        setNext(a.next);
      },
      (e: unknown) => ask === asked.current && failed(e),
    );
    // `activity` is made again on every render; the list is asked for again only when whose it is changes, or on Refresh.
  }, [who, round]);

  const more = (event: { currentTarget: HTMLElement }) => {
    if (next === null || loading) return;
    const ask = asked.current;
    const from = document.activeElement === event.currentTarget ? (items?.length ?? 0) : null;
    setLoading(true);
    setProblem(null);
    activity(who, next)
      .then(
        (a) => {
          if (ask !== asked.current) return;
          if (from !== null && a.actions.length > 0) focusAt.current = from;
          setItems((was) => [...(was ?? []), ...a.actions]);
          setNext(a.next);
        },
        (e: unknown) => ask === asked.current && failed(e),
      )
      .finally(() => setLoading(false));
  };

  return (
    <section className="activity" aria-labelledby="activity-heading">
      <h2 id="activity-heading">What AI tools did</h2>
      <p className="hint">
        Changes an AI tool made to a page's text are in that page's history. Everything else done through an access key, a connected app or chat is listed here for 90 days.
      </p>
      {everyone ? (
        <fieldset>
          <legend>Whose</legend>
          <label>
            <input type="radio" name="activity-who" checked={who === "mine"} onChange={() => setWho("mine")} />
            Yours
          </label>
          <label>
            <input type="radio" name="activity-who" checked={who === "everyone"} onChange={() => setWho("everyone")} />
            Everyone's
          </label>
        </fieldset>
      ) : null}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {items === null ? (
        problem === null ? (
          <p className="hint">Loading…</p>
        ) : null
      ) : items.length === 0 ? (
        <p className="empty">{who === "mine" ? "No AI tool has done anything here for you yet." : "No AI tool has done anything here yet."}</p>
      ) : (
        <ul ref={list} className="tokens-list activity-list" aria-label={who === "mine" ? "What your AI tools did" : "What everyone's AI tools did"}>
          {items.map((a) => (
            <li key={a.id} tabIndex={-1}>
              <p className="token-line">
                <span>
                  <strong>{DID[a.action]}</strong> {what(a)}
                </span>
              </p>
              <p className="token-facts">
                <span>{when(a.at)}</span>
                {who === "everyone" ? <span>{a.person === null ? "A deleted account" : (a.person.name ?? "Someone who left")}</span> : null}
                <span>{a.via === "chat" ? "Chat" : (a.tokenName ?? "An access key")}</span>
              </p>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="link" onClick={() => setRound((r) => r + 1)}>
        Refresh
      </button>{" "}
      {next === null || items === null ? null : (
        <button type="button" className="link" disabled={loading} onClick={more}>
          {loading ? "Loading…" : "Show more"}
        </button>
      )}
    </section>
  );
}
