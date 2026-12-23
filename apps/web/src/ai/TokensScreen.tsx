import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Activity, ActivityWho, MadeToken, NewToken, TokenLevel, Tokens, TokenView } from "../workspace/api.ts";
import { AgentActivity } from "./AgentActivity.tsx";

/**
 * The Tokens screen (M6 PR 3a; docs/design/m6-ai-mcp.md, "API tokens"; decision 0083), for members and up while MCP is
 * on. A person makes tokens for themselves, sees the new one once, and revokes their own; owners and admins also see
 * everyone's working tokens and revoke any. It needs the network: nothing of it is kept on the device.
 */
export type TokensScreenProps = {
  workspaceName: string;
  tokens: () => Promise<Tokens>;
  make: (input: NewToken) => Promise<MadeToken>;
  revoke: (id: string) => Promise<void>;
  /** What agents did (M6 PR 4b); the list isn't shown without it. */
  activity?: (who: ActivityWho, cursor: string | null) => Promise<Activity>;
  /** Copies text for the person; resolves false when the browser wouldn't. */
  copy?: (text: string) => Promise<boolean>;
};

export const LEVEL_NAMES: Readonly<Record<TokenLevel, string>> = {
  read: "Read",
  write: "Read and write",
  trash: "Read, write and move to the trash",
};
const EXPIRIES: ReadonlyArray<{ days: number | null; label: string }> = [
  { days: 7, label: "In 7 days" },
  { days: 30, label: "In 30 days" },
  { days: 90, label: "In 90 days" },
  { days: 365, label: "In a year" },
  { days: null, label: "Never" },
];

const copyText = async (text: string) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

/** A date as the person reads it, with no time. */
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Where an MCP client connects: this server's /mcp, on the same origin as the app. */
const mcpAddress = `${typeof location === "undefined" ? "" : location.origin}/mcp`;

/**
 * What a token is called on a button: its name and its first characters, since two tokens can share a name; a
 * connected app, which has no token of its own, by its name and when it was connected.
 */
const called = (t: TokenView) => (t.prefix === null ? `${t.name} (connected app, ${day(t.createdAt)})` : `${t.name} (${t.prefix}…)`);

export function TokensScreen({ workspaceName, tokens, make, revoke, activity, copy = copyText }: TokensScreenProps) {
  const [list, setList] = useState<Tokens | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; level: TokenLevel; days: number | null }>({ name: "", level: "read", days: 90 });
  const [made, setMade] = useState<MadeToken | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  // What a screen reader is told after each step, in a region that is always there, so the change is heard.
  const [said, setSaid] = useState("");
  // Where the keyboard goes once the next render is drawn: a control that took its place, or the start of the form.
  const [focusTo, setFocusTo] = useState<string | null>(null);
  const shownToken = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // A second click arrives before the button is drawn disabled: this keeps it from starting a second change.
  const working = useRef(false);

  const failed = (what: string) => (e: unknown) =>
    setProblem((e as { status?: number }).status === 0 ? `${what} needs a connection. Try again once you're online.` : `${what} didn't work: ${(e as Error).message}`);
  useEffect(() => {
    let live = true;
    tokens().then(
      (t) => live && setList(t),
      (e: unknown) => live && failed("Seeing your keys")(e),
    );
    return () => {
      live = false;
    };
    // Asked once, when the screen opens: `tokens` is made again on every render.
  }, []);
  // The new token has the keyboard, selected, ready to copy, as soon as it shows.
  useEffect(() => {
    if (made === null) return;
    shownToken.current?.focus();
    shownToken.current?.select();
  }, [made]);
  useEffect(() => {
    if (focusTo === null) return;
    setFocusTo(null);
    const target = focusTo === "name" ? (nameField.current ?? headingRef.current) : document.getElementById(focusTo);
    target?.focus();
  }, [focusTo]);

  /** Runs a change, reporting its failure in its own words; true when it went through. */
  const act = async (what: string, work: () => Promise<void>): Promise<boolean> => {
    if (working.current) return false;
    working.current = true;
    setProblem(null);
    setBusy(true);
    try {
      await work();
      return true;
    } catch (e) {
      failed(what)(e);
      return false;
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  /** The list again after a change, which went through whether or not this does. */
  const refresh = async (done: string) => {
    try {
      setList(await tokens());
    } catch (e) {
      setProblem(`${done}, but the list couldn't be brought up to date: ${(e as { status?: number }).status === 0 ? "you're offline" : (e as Error).message}.`);
    }
  };

  const heading = (
    <h1 id="tokens-heading" ref={headingRef} tabIndex={-1}>
      Connected AI tools
    </h1>
  );
  const status = (
    <p className="visually-hidden" role="status">
      {said}
    </p>
  );
  if (list === null) {
    return (
      <section className="members tokens" aria-labelledby="tokens-heading">
        {heading}
        {status}
        {problem === null ? <p className="hint">Loading…</p> : <p className="problem" role="alert">{problem}</p>}
      </section>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = form.name.trim();
    if (name === "") return setProblem("Give the key a name, such as the tool or device it's for.");
    if ([...name].length > 100) return setProblem("A key's name is at most 100 characters.");
    void (async () => {
      let result: MadeToken | null = null;
      const ok = await act("Making the key", async () => {
        result = await make({ name, level: form.level, expiresInDays: form.days });
      });
      if (!ok || result === null) return;
      setMade(result);
      setCopied(null);
      setForm({ name: "", level: "read", days: 90 });
      setSaid(`Key “${name}” made. Copy it now: it won't be shown again.`);
      await refresh("The key was made");
    })();
  };
  const doRevoke = (t: TokenView) =>
    void (async () => {
      let gone = false;
      await act("Revoking it", async () => {
        try {
          await revoke(t.id);
        } catch (e) {
          // Revoked already, by an owner or admin, or by the person leaving: it's gone either way.
          if ((e as { status?: number }).status !== 404) throw e;
        }
        gone = true;
      });
      setRevoking(null);
      if (gone) {
        if (made?.view.id === t.id) setMade(null);
        setSaid(`“${t.name}” revoked.`);
        setFocusTo("name");
      }
      // Whatever happened, the list shows what's true now.
      await refresh(gone ? "It was revoked" : "Revoking didn't work");
    })();

  // A list rather than a table, so a phone shows every token whole, with its Revoke button in reach.
  const table = (rows: TokenView[], whose: boolean) => (
    <ul className="tokens-list">
      {rows.map((t) => (
        <li key={t.id} aria-labelledby={`token-${t.id}`}>
          <div className="token-line">
            <strong id={`token-${t.id}`}>{t.name}</strong>
            {revoking === t.id ? (
              <span role="group" aria-label={`Revoke ${called(t)}?`}>
                <button type="button" id={`confirm-${t.id}`} className="danger" disabled={busy} onClick={() => doRevoke(t)}>
                  Revoke {t.name}
                </button>{" "}
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => {
                    setRevoking(null);
                    setFocusTo(`revoke-${t.id}`);
                  }}
                >
                  Keep it
                </button>
              </span>
            ) : (
              <button
                type="button"
                id={`revoke-${t.id}`}
                className="link"
                disabled={busy}
                onClick={() => {
                  setRevoking(t.id);
                  setFocusTo(`confirm-${t.id}`);
                }}
                aria-label={`Revoke ${called(t)}`}
              >
                Revoke
              </button>
            )}
          </div>
          <p className="token-facts">
            {whose ? <span>{t.person.name ?? "Someone who left"}</span> : null}
            <span>{LEVEL_NAMES[t.level]}</span>
            {t.prefix === null ? (
              <span>
                Connected app
                {t.app?.kind === "metadata" ? `, from ${t.app.host}` : t.app?.kind === "registered" ? ", registered itself" : ""}
              </span>
            ) : (
              <span>
                Starts with <code>{t.prefix}…</code>
              </span>
            )}
            <span>Made {day(t.createdAt)}</span>
            <span>Last used {t.lastUsedAt === null ? "never" : day(t.lastUsedAt)}</span>
            <span>{t.expired ? <strong>Expired</strong> : t.expiresAt === null ? "Never expires" : `Expires ${day(t.expiresAt)}`}</span>
          </p>
        </li>
      ))}
    </ul>
  );
  const others = list.everyone?.filter((t) => !list.mine.some((m) => m.id === t.id)) ?? null;

  return (
    <section className="members tokens" aria-labelledby="tokens-heading">
      {heading}
      {status}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      {!list.mcpEnabled ? (
        <p className="empty">{workspaceName} doesn't let members connect their own AI tools, so keys can't be made or used here. An owner or admin can turn it on in Settings, under AI. Keys and connected apps you have are listed below, to revoke.</p>
      ) : (
        <>
          <p className="hint">
            An access key lets an AI tool of yours, such as Claude, Claude Code or Cursor, read and change {workspaceName} as you. It never does more than you
            can, and what you allow it can limit it further. It works with any tool that can add an “MCP server”.
          </p>
          <p className="hint warning">
            Don't put your key in a connector a whole team shares: everyone using it would act as you, your Private pages included. Each person makes their own.
          </p>
          {made === null ? null : (
            <div className="made-token" role="group" aria-label="Your new key">
              <label>
                Your new key, “{made.view.name}”
                <input ref={shownToken} readOnly value={made.token} spellCheck={false} autoComplete="off" />
              </label>
              <p>Copy it now: it won't be shown again. If you lose it, revoke it and make another.</p>
              <p>
                In your tool, add an MCP server at <code>{mcpAddress}</code> (HTTP), sending the header <code>Authorization: Bearer</code> followed by the key.
              </p>
              <button
                type="button"
                onClick={() => {
                  void copy(made.token).then((ok) => {
                    setCopied(ok);
                    setSaid(ok ? "Copied." : "Couldn't copy: select the key and copy it yourself.");
                  });
                }}
              >
                Copy
              </button>{" "}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setMade(null);
                  setCopied(null);
                  setFocusTo("name");
                }}
              >
                Done
              </button>
              {copied === null ? null : <p className={copied ? "hint" : "problem"}>{copied ? "Copied." : "Couldn't copy: select the key and copy it yourself."}</p>}
            </div>
          )}
          <form onSubmit={submit} aria-label="Make an access key">
            <label>
              Name
              <input ref={nameField} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Claude Code on my laptop" />
            </label>
            <fieldset>
              <legend>What it may do</legend>
              {(Object.keys(LEVEL_NAMES) as TokenLevel[]).map((level) => (
                <label key={level}>
                  <input type="radio" name="token-level" checked={form.level === level} onChange={() => setForm({ ...form, level })} />
                  {LEVEL_NAMES[level]}
                </label>
              ))}
            </fieldset>
            <label>
              Expires
              <select value={form.days === null ? "never" : String(form.days)} onChange={(e) => setForm({ ...form, days: e.target.value === "never" ? null : Number(e.target.value) })}>
                {EXPIRIES.map((x) => (
                  <option key={x.label} value={x.days === null ? "never" : String(x.days)}>
                    {x.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="primary" disabled={busy}>
              Make key
            </button>
          </form>
        </>
      )}
      <h2>Your keys and connected apps</h2>
      {list.mine.length === 0 ? <p className="empty">You have none here.</p> : table(list.mine, false)}
      {others === null ? null : (
        <>
          <h2>Everyone else's</h2>
          <p className="hint">As an owner or admin you can revoke anyone's here. They stop by themselves when their person leaves {workspaceName}.</p>
          {others.length === 0 ? <p className="empty">Nobody else has any here.</p> : table(others, true)}
        </>
      )}
      {activity === undefined ? null : <AgentActivity activity={activity} everyone={list.everyone !== null} />}
    </section>
  );
}
