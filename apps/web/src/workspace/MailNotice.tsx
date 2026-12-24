import { useEffect, useRef, useState } from "react";
import type { MailStatus } from "./api.ts";

/** How often a tab left open asks again. */
export const MAIL_CHECK_MS = 10 * 60 * 1000;
/** A line dismissed stays away this long, unless it has something new to say. */
export const DISMISSED_MS = 7 * 24 * 60 * 60 * 1000;
const NOTHING: MailStatus = { used: null, refused: null };
const KEY = "mail-notice-dismissed";

type Kept = Pick<Storage, "getItem" | "setItem">;
type Dismissed = Record<string, number>;

/** The browser's storage, or none where reading it is refused, which throws. */
function local(): Kept | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function read(storage: Kept | undefined): Dismissed {
  try {
    const value: unknown = JSON.parse(storage?.getItem(KEY) ?? "{}");
    return typeof value === "object" && value !== null ? (value as Dismissed) : {};
  } catch {
    return {};
  }
}

/** What there is to say, each with a key that changes when it is news again. */
function lines({ used, refused }: MailStatus): Array<{ key: string; text: string }> {
  const out: Array<{ key: string; text: string }> = [];
  if (refused !== null) {
    const now = refused.since ? "Codes have been sent since." : "None has been sent since, so people may be unable to sign in by code.";
    out.push({ key: `refused:${refused.at}`, text: `A sign-in code couldn't be sent on ${new Date(refused.at).toLocaleString()}: ${refused.why}. ${now}` });
  }
  if (used !== null && used.level !== null) {
    const count = `${used.sent.toLocaleString()} emails sent ${used.per === "day" ? "today" : `since ${new Date(used.since).toLocaleDateString(undefined, { timeZone: "UTC" })}`}, of a limit of ${used.limit.toLocaleString()}.`;
    const next = used.level === "reached" ? " The provider may refuse more, sign-in codes too, or charge for them." : "";
    const held = used.holding ? " Notification emails are waiting, so that sign-in codes can still go." : "";
    // A new day or month of the provider's is a new allowance, so its line isn't the one dismissed.
    out.push({ key: used.fixed ? `${used.level}:${used.since}` : used.level, text: `${count}${next}${held}` });
  }
  return out;
}

/**
 * How email is going, for whoever runs the server (decision 0139): the server sends `status` to that account only, so
 * everyone else has nothing here and asks for nothing.
 */
export function MailNotice({ status, refresh, storage = local() }: { status: MailStatus | null; refresh: () => Promise<MailStatus | null | undefined>; storage?: Kept }) {
  const [latest, setLatest] = useState(status ?? NOTHING);
  const [dismissed, setDismissed] = useState(() => read(storage));
  const place = useRef<HTMLDivElement>(null);
  const asking = useRef(refresh);
  asking.current = refresh;
  useEffect(() => setLatest(status ?? NOTHING), [status]);
  useEffect(() => {
    let live = true;
    // Offline, or the server couldn't say: what was last known stays.
    const timer = setInterval(() => void asking.current().then((s) => live && s != null && setLatest(s), () => {}), MAIL_CHECK_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  const shown = lines(latest).filter(({ key }) => !(Date.now() - (dismissed[key] ?? 0) < DISMISSED_MS));
  const dismiss = () => {
    // Only what is still away is kept, so the list doesn't grow.
    const still = Object.entries(dismissed).filter(([, at]) => Date.now() - at < DISMISSED_MS);
    const next = Object.fromEntries([...still, ...shown.map(({ key }) => [key, Date.now()] as const)]);
    setDismissed(next);
    try {
      storage?.setItem(KEY, JSON.stringify(next));
    } catch {
      // Storage full or refused: dismissed until the page is loaded again.
    }
    // The button goes with the lines; without this the focus would be lost.
    place.current?.focus();
  };
  // Always there, so a line that comes while the app is open is read out.
  return (
    <div role="status" ref={place} tabIndex={-1} className="mail-status">
      {shown.length === 0 ? null : (
        <section className="notice mail-notice" aria-label="Email from this server">
          <div>
            {shown.map(({ key, text }) => (
              <p key={key}>{text}</p>
            ))}
            <p className="hint">Only you see this, because you run this server.</p>
          </div>
          <button type="button" onClick={dismiss}>
            Dismiss
          </button>
        </section>
      )}
    </div>
  );
}
