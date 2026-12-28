import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AiMode, AiOwn, AiSettings, AiSettingsChange } from "../workspace/api.ts";

/**
 * The AI screen, beside Members, for owners and admins (M6 PR 1; docs/design/m6-ai-mcp.md, "Where the model runs" and
 * "Metering and caps"). It switches AI on and off, says where requests go, takes a workspace's own key or endpoint
 * (checked by listing its models before it is saved, and never shown again but for its last four characters), sets the
 * model and caps, and shows the month's use. It needs the network: nothing of it is kept on the device.
 */
export type AiScreenProps = {
  workspaceName: string;
  settings: () => Promise<AiSettings>;
  save: (change: AiSettingsChange) => Promise<AiSettings>;
  check: (own: AiOwn) => Promise<string[]>;
  saveKey: (own: AiOwn & { model: string }) => Promise<AiSettings>;
  /** The models the saved key or endpoint offers. */
  models: () => Promise<string[]>;
  saveModel: (model: string) => Promise<AiSettings>;
  forgetKey: () => Promise<AiSettings>;
  csv: (month?: string) => Promise<string>;
  /** Saves a file the person asked for. */
  download?: (name: string, text: string) => void;
  /** Told after a change is saved, so what the rest of the workspace shows (Chat, the Tokens link) follows at once. */
  changed?: () => void;
  /** Shown under it once it has loaded, or can't: before, it would be pushed down as the settings come. */
  children?: ReactNode;
};

const MODEL_NAMES: Readonly<Record<string, string>> = {
  "claude-opus-5-5": "Claude Opus 5.5 (best answers)",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (faster, half the price)",
  "claude-haiku-5-5": "Claude Haiku 5.5 (fastest, cheapest)",
};
const MODES: ReadonlyArray<{ mode: AiMode; label: string }> = [
  { mode: "managed", label: "Managed by us" },
  { mode: "anthropic-key", label: "Your own Anthropic key" },
  { mode: "openai-key", label: "Your own OpenAI key" },
  { mode: "endpoint", label: "Another AI service (OpenAI-compatible)" },
];

/** Millionths of a dollar as dollars and cents, rounded up so a cost never reads lower than it is. */
export const dollars = (micros: number): string => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;
/** A typed amount of dollars as millionths; null for an empty field, undefined for one that isn't an amount. */
export function microsOf(text: string): number | null | undefined {
  const t = text.trim().replace(/^\$/, "");
  if (t === "") return null;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(t)) return undefined;
  return Math.round(Number(t) * 100) * 10_000;
}
const fieldOf = (micros: number | null) => (micros === null ? "" : (micros / 1_000_000).toFixed(2));

const saveFile = (name: string, text: string) => {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  // Some browsers start the download after the click returns: the address is let go once they have.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

export function AiScreen({ workspaceName, settings, save, check, saveKey, models, saveModel, forgetKey, csv, download = saveFile, changed, children }: AiScreenProps) {
  const [now, setNow] = useState<AiSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // A key or endpoint being set up: the mode chosen, what was typed, and the models a check found.
  const [own, setOwn] = useState<{ mode: Exclude<AiMode, "managed">; key: string; endpointUrl: string; models: string[] | null; model: string; /** Opened by a button that is gone now, so the keyboard goes to its first field. */ focus: boolean } | null>(null);
  /** Another model being chosen for the key or endpoint in use, from those it offers. */
  const [picking, setPicking] = useState<{ models: string[]; model: string } | null>(null);
  const changeModel = useRef<HTMLButtonElement>(null);
  /** The choice of a model just closed: the keyboard goes back to the button that opened it. */
  const closed = useRef(false);
  useEffect(() => {
    if (!closed.current || changeModel.current === null || busy) return;
    closed.current = false;
    changeModel.current.focus();
  });
  const closePicking = () => {
    closed.current = true;
    setPicking(null);
  };
  const [caps, setCaps] = useState({ monthly: "", person: "" });
  const [forgetting, setForgetting] = useState(false);

  const failed = (what: string) => (e: unknown) => setProblem((e as { status?: number }).status === 0 ? `${what} needs a connection. Try again once you're online.` : `${what} didn't work: ${(e as Error).message}`);
  /** `limits`: the limits were saved too. Otherwise one typed and not saved yet stays in its field. */
  const shown = (s: AiSettings, saved = true, limits = false) => {
    setNow(s);
    const field = (typed: string, was: number | null | undefined, is: number | null) => (!limits && was !== undefined && typed !== fieldOf(was) ? typed : fieldOf(is));
    setCaps((c) => ({ monthly: field(c.monthly, now?.monthlyCapMicros, s.monthlyCapMicros), person: field(c.person, now?.personCapMicros, s.personCapMicros) }));
    if (saved) changed?.();
  };
  useEffect(() => {
    let live = true;
    settings().then(
      (s) => live && shown(s, false),
      (e: unknown) => live && failed("Seeing the AI settings")(e),
    );
    return () => {
      live = false;
    };
    // Asked once, when the screen opens: `settings` is made again on every render.
  }, []);

  const act = async (what: string, work: () => Promise<void>, said: string | null = null) => {
    setProblem(null);
    setDone(null);
    setBusy(true);
    try {
      await work();
      setDone(said);
    } catch (e) {
      failed(what)(e);
    } finally {
      setBusy(false);
    }
  };

  if (now === null) {
    return (
      <>
        <section className="members ai" aria-labelledby="ai-heading">
          <h1 id="ai-heading">AI</h1>
          {problem === null ? <p className="hint">Loading…</p> : <p className="problem" role="alert">{problem}</p>}
        </section>
        {problem === null ? null : children}
      </>
    );
  }

  const choose = (mode: AiMode, focus = false) => {
    setProblem(null);
    setDone(null);
    setPicking(null);
    if (mode === "managed") {
      if (now.mode !== "managed") setForgetting(true);
      setOwn(null);
      return;
    }
    setForgetting(false);
    setOwn({ mode, key: "", endpointUrl: mode === "endpoint" ? (now.endpointUrl ?? "") : "", models: null, model: "", focus });
  };
  const ownBody = (o: NonNullable<typeof own>): AiOwn => ({ mode: o.mode, ...(o.key.trim() === "" ? {} : { key: o.key.trim() }), ...(o.mode === "endpoint" ? { endpointUrl: o.endpointUrl.trim() } : {}) });
  const runCheck = (e: FormEvent) => {
    e.preventDefault();
    if (own === null) return;
    void act("Checking", async () => {
      const models = await check(ownBody(own));
      setOwn({ ...own, models, model: models.includes(now.model) ? now.model : (models[0] ?? "") });
    });
  };
  const saveOwn = () => {
    if (own === null) return;
    void act(
      "Saving",
      async () => {
        shown(await saveKey({ ...ownBody(own), model: own.model }));
        setOwn(null);
      },
      "Saved. Requests go there from now on.",
    );
  };
  const pickModel = () =>
    void act("Looking up the models", async () => {
      const offered = await models();
      setPicking({ models: offered, model: offered.includes(now.model) ? now.model : (offered[0] ?? "") });
    });
  const saveModelPicked = (model: string) =>
    void act(
      "Choosing the model",
      async () => {
        try {
          shown(await saveModel(model));
        } catch (e) {
          // Another admin changed where AI runs: what is there now is shown, so nothing is chosen for it unseen.
          if ((e as { status?: number }).status === 409) {
            shown(await settings());
            closePicking();
          }
          throw e;
        }
        closePicking();
      },
      "Model saved.",
    );
  const saveCaps = (e: FormEvent) => {
    e.preventDefault();
    const monthly = microsOf(caps.monthly);
    const person = microsOf(caps.person);
    if (monthly === undefined || person === undefined) return setProblem("Write each limit as dollars, such as 25 or 12.50, or leave it empty for none.");
    void act("Saving the limits", async () => shown(await save({ monthlyCapMicros: monthly, personCapMicros: person }), true, true), "Limits saved.");
  };

  const claude = now.mode === "managed" || now.mode === "anthropic-key";
  // The server's cap holds for managed AI only; a workspace's own key or endpoint has only the admins' cap.
  const capMicros = now.mode === "managed" ? Math.min(now.serverCapMicros, now.monthlyCapMicros ?? Number.MAX_SAFE_INTEGER) : now.monthlyCapMicros;
  const month = now.month;
  return (
    <>
      <section className="members ai" aria-labelledby="ai-heading">
        <h1 id="ai-heading">AI</h1>
        <label className="switch">
          <input type="checkbox" aria-describedby="ai-switch-hint" checked={now.aiEnabled} disabled={busy} onChange={(e) => void act("Switching AI", async () => shown(await save({ aiEnabled: e.target.checked })))} />
          AI for {workspaceName}
        </label>
        <p className="hint" id="ai-switch-hint">Members can ask AI to improve, shorten, fix, summarize, translate or continue text they select. Only that text, the page's title and a little text around it are sent. Guests never see AI.</p>
        <label className="switch">
          <input type="checkbox" aria-describedby="mcp-switch-hint" checked={now.mcpEnabled} disabled={busy} onChange={(e) => void act("Changing that", async () => shown(await save({ mcpEnabled: e.target.checked })))} />
          Let members connect their own AI tools
        </label>
        <p className="hint" id="mcp-switch-hint">
          A tool such as Claude Code or Cursor can then read and change {workspaceName} as the member who connected it, with no more access than they have. Members do it in Settings, under
          Connected AI tools, with any tool that can add an “MCP server”. Turned off, every key and connected app here stops at once; turned on again, they work again. It doesn't depend on AI
          being on: the tool pays for its own model.
        </p>
        {now.keyBroken ? (
          <p className="problem" role="alert">
            The provider no longer takes this workspace's key, so AI is off until a new one is saved.
          </p>
        ) : null}

        {!now.managedOnPlan && now.mode === "managed" && own === null ? (
          <p className="problem" role="alert">
            The workspace's plan has no managed AI, so AI is off until the workspace's own key or AI service is set below, or the plan changes.
          </p>
        ) : null}

        <h2>Where AI runs</h2>
        <fieldset className="ai-modes" disabled={busy} aria-label="Where AI runs">
          {MODES.map(({ mode, label }) => {
            const offPlan = mode === "managed" && now.managedAvailable && !now.managedOnPlan;
            const unavailable = mode === "managed" ? !now.managedAvailable || offPlan : mode !== "endpoint" && !now.ownKeysAvailable;
            return (
              <label key={mode}>
                <input type="radio" name="ai-mode" checked={(own?.mode ?? (forgetting ? "managed" : now.mode)) === mode} disabled={unavailable} onChange={() => choose(mode)} />
                {label}
                {offPlan ? <span className="hint"> (not on the workspace's plan)</span> : unavailable ? <span className="hint"> (not available here)</span> : null}
              </label>
            );
          })}
        </fieldset>
        {now.mode === "managed" && own === null && !forgetting ? <p className="hint">The workspace pays what the provider charges plus 10%.</p> : null}
        {now.mode !== "managed" && own === null && !forgetting ? (
          <p>
            {now.mode === "endpoint" ? (
              <>
                Requests go to <strong>{now.endpointUrl}</strong>
                {now.keyHint === null ? "" : `, with a key ending in ${now.keyHint}`}.
              </>
            ) : (
              <>Using the workspace's key ending in {now.keyHint}.</>
            )}{" "}
            Members' Private pages are left out unless each one's owner allows it, since whoever holds the key could read what's sent.{" "}
            {/* The option in use is already checked, so choosing it again opens nothing. */}
            {now.mode === "endpoint" || now.ownKeysAvailable ? (
              <button type="button" className="link" disabled={busy} onClick={() => choose(now.mode, true)}>
                {now.mode === "endpoint" ? "Change the address or key" : "Change the key"}
              </button>
            ) : null}
          </p>
        ) : null}
        {forgetting ? (
          <div className="confirm" role="alertdialog" aria-label="Go back to managed AI">
            <p>The saved {now.mode === "endpoint" ? "service" : "key"} is forgotten, and requests go through managed AI, which the workspace pays for.</p>
            <button type="button" className="danger" disabled={busy} onClick={() => void act("Going back to managed AI", async () => (shown(await forgetKey()), setForgetting(false)), "Back to managed AI.")}>
              Use managed AI
            </button>
            <button type="button" className="link" onClick={() => setForgetting(false)}>
              Cancel
            </button>
          </div>
        ) : null}
        {own === null ? null : (
          <form className="ai-own" onSubmit={runCheck}>
            {own.mode === "endpoint" ? (
              <label>
                The service's address
                <input type="url" autoFocus={own.focus} required placeholder="https://llm.example.com/v1" value={own.endpointUrl} onChange={(e) => setOwn({ ...own, endpointUrl: e.target.value, models: null })} />
              </label>
            ) : null}
            {own.mode !== "endpoint" || now.ownKeysAvailable ? (
              <label>
                {own.mode === "endpoint" ? "Key (if the service needs one)" : "Key"}
                <input type="password" autoFocus={own.focus && own.mode !== "endpoint"} autoComplete="off" spellCheck={false} required={own.mode !== "endpoint"} value={own.key} onChange={(e) => setOwn({ ...own, key: e.target.value, models: null })} />
              </label>
            ) : null}
            {own.mode === "endpoint" && now.mode === "endpoint" && now.keyHint !== null && own.key.trim() === "" ? <p className="hint">The saved key, ending in {now.keyHint}, isn't kept: enter the key again. Leave it empty only if the service needs none.</p> : null}
            {own.mode !== "endpoint" || now.ownKeysAvailable ? (
              <p className="hint">It's checked by listing its models, kept sealed on the server and never shown again but for its last four characters.</p>
            ) : (
              <p className="hint">Keys can't be saved here: whoever runs this server hasn't set that up. Only a service that needs no key works until they do.</p>
            )}
            <div className="actions">
              <button type="submit" className={own.models === null ? "primary" : "secondary"} disabled={busy}>
                Check
              </button>
              <button type="button" className="link" onClick={() => setOwn(null)}>
                Cancel
              </button>
            </div>
            {own.models === null ? null : own.models.length === 0 ? (
              <p className="problem" role="alert">
                It works, but offers no model to use.
              </p>
            ) : (
              <div className="ai-pick">
                <label>
                  Model
                  <select value={own.model} onChange={(e) => setOwn({ ...own, model: e.target.value })}>
                    {own.models.map((m) => (
                      <option key={m} value={m}>
                        {MODEL_NAMES[m] ?? m}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" className="primary" disabled={busy || own.model === ""} onClick={saveOwn}>
                  Save
                </button>
              </div>
            )}
          </form>
        )}

        {claude && own === null ? (
          <label className="ai-model">
            Model
            <select value={now.model} disabled={busy} onChange={(e) => void act("Choosing the model", async () => shown(await save({ model: e.target.value })), "Model saved.")}>
              {now.claudeModels.map((m) => (
                <option key={m} value={m}>
                  {MODEL_NAMES[m] ?? m}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {!claude && own === null && !forgetting && picking === null ? (
          <p>
            Model: {now.model}{" "}
            <button ref={changeModel} type="button" className="link" disabled={busy} onClick={pickModel}>
              Change model
            </button>
          </p>
        ) : null}
        {picking === null ? null : picking.models.length === 0 ? (
          <p className="problem" role="alert">
            It offers no model to use.{" "}
            <button type="button" className="link" onClick={closePicking}>
              Close
            </button>
          </p>
        ) : (
          <form
            className="ai-pick"
            onSubmit={(e) => {
              e.preventDefault();
              saveModelPicked(picking.model);
            }}
          >
            <label>
              Model
              {/* The button that opened this is gone: the keyboard goes on from here. */}
              <select autoFocus value={picking.model} disabled={busy} onChange={(e) => setPicking({ ...picking, model: e.target.value })}>
                {picking.models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
            <button type="button" className="link" disabled={busy} onClick={() => {
                setProblem(null);
                closePicking();
              }}>
              Cancel
            </button>
          </form>
        )}

        <h2>Limits</h2>
        <form className="ai-caps" onSubmit={saveCaps}>
          <label>
            Each month, for the workspace (dollars)
            <input inputMode="decimal" value={caps.monthly} placeholder="No limit" onChange={(e) => setCaps({ ...caps, monthly: e.target.value })} />
          </label>
          <label>
            Each month, for each person (dollars)
            <input inputMode="decimal" value={caps.person} placeholder="No limit" onChange={(e) => setCaps({ ...caps, person: e.target.value })} />
          </label>
          {now.mode === "managed" && !now.billed ? <p className="hint">This server allows managed AI at most {dollars(now.serverCapMicros)} a month for a workspace.</p> : null}
          {now.mode === "managed" && now.billed && now.paymentFailing ? (
            <p className="hint">
              The workspace's last payment failed, so managed AI is held to {dollars(now.serverCapMicros)} a month until it is paid, whatever the limit above says. Owners can update the card in Settings, under Billing.
            </p>
          ) : null}
          {now.mode === "managed" && now.billed && !now.paymentFailing ? (
            <p className="hint">
              Managed AI is billed to this workspace at cost plus 10%, up to {dollars(now.serverCapMicros)} a month: the workspace limit above, or {dollars(now.paidDefaultMicros)} without one. The most it can be is {dollars(now.paidMaxMicros)}; write to us for more.
            </p>
          ) : null}
          {now.mode === "openai-key" || now.mode === "endpoint" ? <p className="hint">Costs aren't known for this provider, so these limits count nothing until they are.</p> : null}
          <button type="submit" className="secondary" disabled={busy}>
            Save limits
          </button>
        </form>

        <h2>This month</h2>
        <p>
          {dollars(month.spentMicros)}
          {capMicros === null ? "" : ` of ${dollars(capMicros)}`} in {month.requests === 1 ? "1 request" : `${month.requests} requests`}
          {month.reservedMicros > 0 ? `, ${dollars(month.reservedMicros)} of it held for answers still being written` : ""}.
        </p>
        {month.byPerson.length === 0 ? null : (
          <table className="ai-usage">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Requests</th>
                <th scope="col">Cost</th>
              </tr>
            </thead>
            <tbody>
              {month.byPerson.map((p) => (
                <tr key={p.userId ?? "gone"}>
                  <td>{p.name ?? "A deleted account"}</td>
                  <td>{p.requests}</td>
                  <td>{dollars(p.spentMicros)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <button type="button" className="link" disabled={busy} onClick={() => void act("Downloading the month", async () => download(`ai-usage-${month.month.slice(0, 7)}.csv`, await csv(month.month.slice(0, 7))))}>
          Download as CSV
        </button>

        {done === null ? null : <p role="status">{done}</p>}
        {problem === null ? null : (
          <p className="problem" role="alert">
            {problem}
          </p>
        )}
      </section>
      {children}
    </>
  );
}
