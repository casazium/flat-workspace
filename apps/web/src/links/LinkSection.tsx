import { useState } from "react";
import type { LinkRow } from "../rows/queries.ts";
import { useDialogHold } from "../workspace/Dialog.tsx";

/**
 * The share dialog's links (M2 PR 12c; decision 0033): anyone with a page's link can read it and the pages under it,
 * live, without an account. A link's URL is shown once, when it is made, and kept nowhere: to share the page again
 * later, replace the link, which revokes the old one. Making and revoking are written on the device and checked by the
 * server; a refusal shows under "Couldn't save".
 */
export type LinkSectionProps = {
  /** The live links that reach this page (`rows.links`), its own first. */
  links: readonly LinkRow[];
  /** Whether the workspace lets its pages be linked. */
  enabled: boolean;
  /** Who is looking, to name their own links "you". */
  me: string;
  /** Makes a link, revoking `replacing` with it; resolves to its URL, or null if it wasn't made. */
  onMake: (replacing: readonly string[]) => Promise<string | null>;
  onRevoke: (id: string) => void;
  /** The day a time falls on, as the dialog shows it. */
  day?: (iso: string) => string;
  copy?: (text: string) => Promise<void>;
};

const defaultDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const defaultCopy = async (text: string) => {
  if (navigator.clipboard === undefined) throw new Error("no clipboard");
  await navigator.clipboard.writeText(text);
};
const shown = (title: string) => `“${title.trim() === "" ? "Untitled" : title}”`;

/** Why a link opens nothing although it isn't revoked: its maker can't make links any more (`packages/access`). */
function broken(l: LinkRow): string | null {
  if (l.role === null) return "doesn't open: its maker left the workspace";
  return l.role === "guest" ? "doesn't open: its maker is now a guest" : null;
}

export function LinkSection({ links, enabled, me, onMake, onRevoke, day = defaultDay, copy = defaultCopy }: LinkSectionProps) {
  const own = links.filter((l) => l.depth === 0);
  const above = links.filter((l) => l.depth > 0);
  // The URL of the link just made: shown until the dialog closes, and never again.
  const [made, setMade] = useState<string | null>(null);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const [busy, setBusy] = useState(false);
  // Until it is copied, a stray press beside the dialog would lose it for good.
  useDialogHold(busy || (made !== null && copied !== "yes"));
  const maker = (l: LinkRow) => (l.createdBy === me ? "you" : l.name.trim() === "" ? "a former member" : l.name);

  const make = () => {
    setBusy(true);
    setCopied("no");
    void onMake(own.map((l) => l.id))
      .then((url) => setMade(url))
      .finally(() => setBusy(false));
  };
  const copyMade = (url: string) =>
    void copy(url).then(
      () => setCopied("yes"),
      () => setCopied("failed"),
    );

  return (
    <section className="link-section" aria-labelledby="link-heading">
      <h3 id="link-heading">Anyone with the link</h3>
      <p className="hint">A link lets anyone who has it read this page and the pages inside it, live, without signing in. They can't edit or see who else is here.</p>
      {enabled ? null : <p className="hint">Links are turned off in this workspace, so no link to its pages opens.</p>}
      {made === null ? null : (
        <div className="link-made" role="group" aria-label="New link">
          <p>
            <strong>Copy this link now.</strong> It's shown only once: to share the page again later, replace the link.
          </p>
          <input type="text" readOnly aria-label="Link" value={made} onFocus={(e) => e.currentTarget.select()} onCopy={() => setCopied("yes")} />
          <button type="button" onClick={() => copyMade(made)}>
            {copied === "yes" ? "Copied" : "Copy link"}
          </button>
          {copied === "failed" ? <p className="hint">Couldn't copy. Select the link and copy it yourself.</p> : null}
        </div>
      )}
      {own.length === 0 ? (
        <p className="empty">No link to this page.</p>
      ) : (
        <ul aria-label="Links to this page">
          {own.map((l) => {
            const note = broken(l);
            return (
              <li key={l.id}>
                <span className="name">
                  Link made by {maker(l)}, {l.createdAt === null ? "just now" : day(l.createdAt)}
                  <span className="hint">
                    {" "}
                    · {l.lastViewedAt === null ? "not opened yet" : `last opened ${day(l.lastViewedAt)}`}
                    {note === null ? null : ` · ${note}`}
                  </span>
                </span>
                <button type="button" className="link" aria-label={`Revoke the link made by ${maker(l)}`} onClick={() => onRevoke(l.id)}>
                  Revoke
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {above.length === 0 ? null : (
        <ul aria-label="Links through pages above">
          {above.map((l) => (
            <li key={l.id}>
              <span className="name">
                Also open to anyone with the link to {shown(l.fromTitle)}, made by {maker(l)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {enabled ? (
        <button type="button" disabled={busy} onClick={make}>
          {own.length === 0 ? "Make a link" : own.length === 1 ? "Replace link" : "Replace links"}
        </button>
      ) : null}
      {enabled && own.length > 0 ? <p className="hint">Replacing makes a new link and stops the old one working.</p> : null}
    </section>
  );
}
