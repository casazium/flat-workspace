import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { LEVEL_NAMES } from "../ai/TokensScreen.tsx";
import { ApiError, SIGN_OUT_PENDING_CODE, type Api, type OAuthCheck, type TokenLevel } from "../workspace/api.ts";
import { SignIn } from "../workspace/SignIn.tsx";
import { Brand } from "../ui/Brand.tsx";

/**
 * The OAuth consent screen at /oauth/authorize (M6 PR 4a; docs/design/m6-ai-mcp.md, "The MCP server"; decision 0085):
 * an AI tool asks to connect to a workspace as the person, and the person chooses the workspace, what it may do and for
 * how long, or says no. The page never sends the person anywhere without a click: a request that doesn't check out
 * says why, with at most a link back to the app.
 */
export type ConsentPageProps = {
  api: Pick<Api, "oauthCheck" | "oauthApprove" | "oauthDeny" | "requestCode" | "signIn" | "signInMethods" | "googleUrl">;
  /** The page's query, "?" included. */
  search: string;
  /** Leaves the page for the app; tests replace it. */
  go?: (url: string) => void;
  /** Where the request waits while Google sign-in leaves the page; tests replace it. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
};

export const KEPT = "oauth-authorize-request";
const LEVELS: readonly TokenLevel[] = ["read", "write", "trash"];
const EXPIRIES: ReadonlyArray<{ days: number; label: string }> = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "A year" },
];

/**
 * The request's parameters from the page's query, or from the tab's storage when Google sign-in brought the person
 * back (`?resume`, with `error` too when it failed). A parameter given twice makes the request one nobody can be sure
 * of: null.
 */
export function paramsOf(search: string, storage: ConsentPageProps["storage"]): Record<string, string> | null {
  const query = new URLSearchParams(search);
  const source = query.has("resume") ? new URLSearchParams(storage?.getItem(KEPT) ?? "") : query;
  const params: Record<string, string> = {};
  for (const [k, v] of source) {
    if (k in params) return null;
    params[k] = v;
  }
  return params;
}

const defaultStorage = (): ConsentPageProps["storage"] => {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
};

/** What the consent screen says while a sign-out made offline waits for the server. */
export const SIGN_OUT_PENDING_CONSENT_TEXT = "You signed out on this device, and the server hasn't been told yet. Connect to the internet, then start connecting again from the app.";

export function ConsentPage({ api, search, go = (url) => location.assign(url), storage = defaultStorage() }: ConsentPageProps) {
  const [params] = useState(() => paramsOf(search, storage));
  const [check, setCheck] = useState<OAuthCheck | { state: "loading" } | { state: "failed"; message: string }>({ state: "loading" });
  const [choice, setChoice] = useState<{ workspaceId: string | null; level: TokenLevel; days: number }>({ workspaceId: null, level: "write", days: 90 });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    if (params === null) return;
    try {
      const answer = await api.oauthCheck(params);
      setCheck(answer);
      if (answer.state === "ok") {
        const usable = answer.account?.workspaces.filter((w) => w.mcpEnabled && !w.full) ?? [];
        setChoice((c) => ({
          workspaceId: c.workspaceId ?? (usable.length === 1 ? usable[0]!.id : null),
          level: LEVELS.indexOf(c.level) > LEVELS.indexOf(answer.maxLevel) ? answer.maxLevel : c.level,
          days: c.days,
        }));
      }
    } catch (error) {
      // Signed out on this device, with the server not yet told (M7 PR 6d): nothing can be connected until it is.
      const pending = error instanceof ApiError && error.code === SIGN_OUT_PENDING_CODE;
      setCheck({ state: "failed", message: pending ? SIGN_OUT_PENDING_CONSENT_TEXT : error instanceof ApiError ? error.message : "Something went wrong. Reload the page to try again." });
    }
  }, [api, params]);

  useEffect(() => {
    // Kept for the tab only, so Google sign-in can come back to this request; cleared once it's answered.
    if (params !== null && !new URLSearchParams(search).has("resume")) storage?.setItem(KEPT, new URLSearchParams(params).toString());
    void load();
  }, [load, params, search, storage]);

  useEffect(() => heading.current?.focus(), [check.state]);

  if (params === null) {
    return (
      <main className="page narrow consent">
        <Brand />
        <h1 ref={heading} tabIndex={-1}>
          Can't connect this app
        </h1>
        <p role="alert">The app's request names something more than once, so it can't be trusted. Start connecting again from the app.</p>
      </main>
    );
  }
  if (check.state === "loading") {
    return (
      <main className="page narrow consent" aria-busy="true">
        <Brand />
        <h1 ref={heading} tabIndex={-1}>
          Connect an app
        </h1>
        <p role="status">Checking the app's request…</p>
      </main>
    );
  }
  if (check.state === "untrusted" || check.state === "failed" || check.state === "back") {
    return (
      <main className="page narrow consent">
        <Brand />
        <h1 ref={heading} tabIndex={-1}>
          Can't connect this app
        </h1>
        <p role="alert">{check.message}</p>
        {check.state === "back" ? (
          <p>
            <a href={check.back}>Back to {new URL(check.back).host}</a>
          </p>
        ) : null}
      </main>
    );
  }
  if (check.account === null) {
    return (
      <SignIn
        api={api}
        title={`Sign in to connect ${check.app.name}`}
        next="oauth"
        returned={new URLSearchParams(search).has("resume") ? new URLSearchParams(search).get("error") : null}
        intro={<p>An app wants to connect to your workspace. Sign in first; nothing is connected until you choose.</p>}
        onSignedIn={() => {
          setCheck({ state: "loading" });
          void load();
        }}
      />
    );
  }

  const { app, redirect, maxLevel, account } = check;
  const usable = account.workspaces.filter((w) => w.mcpEnabled && !w.full);
  const answer = async (approved: boolean, event?: FormEvent) => {
    event?.preventDefault();
    if (approved && choice.workspaceId === null) return setProblem("Choose a workspace to connect it to.");
    setBusy(true);
    setProblem(null);
    try {
      const { redirect: to } = approved ? await api.oauthApprove(params, { workspaceId: choice.workspaceId!, level: choice.level, expiresInDays: choice.days, refreshes: app.refreshes }) : await api.oauthDeny(params);
      storage?.removeItem(KEPT);
      go(to);
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : "That didn't work. Try again.");
      setBusy(false);
    }
  };

  return (
    <main className="page narrow consent">
      <Brand />
      <h1 ref={heading} tabIndex={-1}>
        {/* A name is the app's own word; the host its details came from is what can be checked. */}
        Connect “{app.name}”{app.from.kind === "metadata" ? ` from ${app.from.host}` : ""}?
      </h1>
      <p>
        Signed in as <strong>{account.email}</strong>. Not you? Sign out of the workspace first.
      </p>
      <dl className="consent-facts">
        <dt>The app</dt>
        <dd>
          Says it is <strong>{app.name}</strong>
          {app.verified ? null : <> — <strong>not verified</strong></>}
        </dd>
        <dt>Its details came from</dt>
        <dd>{app.from.kind === "metadata" ? app.from.host : "the app itself, which registered here: not verified"}</dd>
        <dt>Connecting sends you to</dt>
        <dd>{redirect.loopback ? <>an app on this computer ({redirect.host})</> : redirect.host}</dd>
      </dl>
      {redirect.loopback ? (
        <p className="hint">Any program on this computer could have opened this page with that name. Connect only if you just started connecting from an app you trust.</p>
      ) : null}
      <p>It will act as you, in the workspace you choose: it sees what you can see there, Private pages included, and does what you allow below.</p>
      {usable.length === 0 ? (
        <p role="alert">
          {account.workspaces.length === 0
            ? "You aren't a member of a workspace that can connect apps. Guests can't."
            : account.workspaces.every((w) => !w.mcpEnabled)
              ? "Your workspaces don't let members connect their own AI tools. An owner or admin turns it on in Settings, under AI."
              : "You have as many access keys and connected apps as a workspace allows. Revoke one first, in Settings under Connected AI tools."}
        </p>
      ) : null}
      <form onSubmit={(e) => void answer(true, e)} aria-label={`Connect ${app.name}`}>
        <fieldset>
          <legend>Workspace</legend>
          {account.workspaces.map((w) => (
            <label key={w.id}>
              <input type="radio" name="consent-workspace" disabled={busy || !w.mcpEnabled || w.full} checked={choice.workspaceId === w.id} onChange={() => setChoice({ ...choice, workspaceId: w.id })} />
              {w.name}
              {!w.mcpEnabled ? " (connecting tools is off)" : w.full ? " (too many already)" : ""}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>What it may do</legend>
          {LEVELS.slice(0, LEVELS.indexOf(maxLevel) + 1).map((level) => (
            <label key={level}>
              <input type="radio" name="consent-level" disabled={busy} checked={choice.level === level} onChange={() => setChoice({ ...choice, level })} />
              {LEVEL_NAMES[level]}
            </label>
          ))}
        </fieldset>
        {app.refreshes ? (
          <label>
            For
            <select value={String(choice.days)} disabled={busy} onChange={(e) => setChoice({ ...choice, days: Number(e.target.value) })}>
              {EXPIRIES.map((x) => (
                <option key={x.days} value={String(x.days)}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p>For an hour: this app can't renew its access, so it will ask you again after that.</p>
        )}
        {problem === null ? null : (
          <p className="problem" role="alert">
            {problem}
          </p>
        )}
        <p className="consent-buttons">
          <button type="submit" className="primary" disabled={busy || usable.length === 0}>
            Connect
          </button>{" "}
          <button type="button" className="link" disabled={busy} onClick={() => void answer(false)}>
            Don't connect
          </button>
        </p>
      </form>
    </main>
  );
}
