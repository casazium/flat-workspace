import { TEMPLATE_CHOICES } from "@workspace/templates";
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { ApiError, type TemplateCopyRequest } from "./api.ts";

/**
 * Starting a page from a template (M1b PR 4; docs/design/m1b-workspace.md, "Templates"; decision 0075). A blank page
 * comes first and is made on the device, so it works offline; a template is copied by the server as the member, so it
 * needs a connection and says so. Each choice is one request with an id of its own: trying again after a failure sends
 * the same id, so a copy the server made but couldn't answer for is the one that opens, not a second.
 */

/** Where the new page goes. */
export type Place = { destination: "top" | "private" | "page"; parentId?: string; label: string };

/** The last request that got no answer, by its choice and place: trying the same again reuses its id. */
export type PendingRequest = { key: string; requestId: string };

export type TemplatePickerProps = {
  places: readonly Place[];
  copy: (request: TemplateCopyRequest) => Promise<string>;
  /** Makes a blank page there, on the device. */
  blank: (place: Place) => void;
  /** Opens the copy once it's made. */
  opened: (pageId: string) => void;
  /** Shown as a dialog when given; without it, the picker is the page (an empty workspace's). */
  onClose?: (() => void) | undefined;
  /** Whether the server is in reach; templates wait for it. Undefined: as the browser says. */
  online?: boolean | undefined;
  today?: () => string;
  newRequestId?: () => string;
  /**
   * Where the unanswered request is kept, when it should outlive this picker: the workspace keeps one for its pickers,
   * so the empty workspace's picker and the dialog share it. Without it, the picker keeps its own.
   */
  pending?: RefObject<PendingRequest | null>;
};

/** The person's own day, YYYY-MM-DD: the copy's dates are theirs, not the server's. */
export function localDay(at: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** A request id: 18 random bytes, 24 base64url characters. */
export function randomRequestId(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const bytes = random(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_");
}

const subscribe = (change: () => void) => {
  addEventListener("online", change);
  addEventListener("offline", change);
  return () => {
    removeEventListener("online", change);
    removeEventListener("offline", change);
  };
};
/** Whether the browser thinks it's online; it can be wrong one way only, so a copy that fails still says so. */
export const useOnline = (): boolean => useSyncExternalStore(subscribe, () => navigator.onLine !== false);

const keyOf = (template: string, place: Place) => `${template}\u0000${place.destination}\u0000${place.parentId ?? ""}`;

export function TemplatePicker({ places, copy, blank, opened, onClose, online: given, today = localDay, newRequestId = randomRequestId, pending: shared }: TemplatePickerProps) {
  const browserOnline = useOnline();
  const online = given ?? browserOnline;
  // The place by its key, not its position, so a place that goes (the open page trashed) can't shift the choice.
  const [where, setWhere] = useState(() => keyOf("", places[0]!));
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ template: string; message: string } | null>(null);
  const own = useRef<PendingRequest | null>(null);
  const pending = shared ?? own;
  const alive = useRef(true);
  const section = useRef<HTMLElement>(null);
  const dialog = onClose !== undefined;
  useEffect(() => {
    // A dialog takes the focus when it opens, and gives it back to what had it when it closes.
    const before = dialog ? (document.activeElement as HTMLElement | null) : null;
    if (dialog) section.current?.focus();
    return () => {
      alive.current = false;
      if (before?.isConnected === true) before.focus();
    };
  }, [dialog]);
  const place = places.find((p) => keyOf("", p) === where) ?? places[0]!;

  const choose = (template: string) => {
    if (busy !== null || !online) return;
    const key = keyOf(template, place);
    const requestId = pending.current?.key === key ? pending.current.requestId : newRequestId();
    pending.current = { key, requestId };
    setBusy(template);
    setProblem(null);
    const request: TemplateCopyRequest = { requestId, template, destination: place.destination, today: today(), ...(place.parentId === undefined ? {} : { parentId: place.parentId }) };
    copy(request).then(
      (pageId) => {
        pending.current = null;
        if (!alive.current) return;
        setBusy(null);
        opened(pageId);
        onClose?.();
      },
      (error: unknown) => {
        if (!alive.current) return;
        setBusy(null);
        // A refusal won't change by asking again with the same id: the next try is a new request.
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) pending.current = null;
        const message =
          !(error instanceof ApiError) || error.status === 0
            ? "Couldn't reach the server."
            : error.status >= 500 || error.message.trim() === ""
              ? "The server had a problem."
              : `${error.message[0]!.toUpperCase()}${error.message.slice(1)}${/[.!?]$/.test(error.message) ? "" : "."}`;
        setProblem({ template, message });
      },
    );
  };

  const name = (id: string) => TEMPLATE_CHOICES.find((c) => c.id === id)?.name ?? id;
  return (
    <section
      ref={section}
      className={dialog ? "template-picker dialog" : "template-picker"}
      role={dialog ? "dialog" : undefined}
      aria-modal={dialog ? true : undefined}
      aria-labelledby="template-heading"
      tabIndex={-1}
      // Escape closes it, as Cancel does, except while a copy is being made.
      onKeyDown={(e) => e.key === "Escape" && busy === null && onClose?.()}
    >
      <h2 id="template-heading">Start a page</h2>
      {places.length > 1 ? (
        <label className="template-place">
          Put it in{" "}
          <select value={keyOf("", place)} onChange={(e) => setWhere(e.target.value)} disabled={busy !== null}>
            {places.map((p) => (
              <option key={keyOf("", p)} value={keyOf("", p)}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <ul className="template-list">
        <li>
          <button type="button" className="template-choice" disabled={busy !== null} onClick={() => blank(place)}>
            <strong>Blank page</strong>
            <span>Start from nothing. Works offline.</span>
          </button>
        </li>
        {TEMPLATE_CHOICES.map((choice) => (
          <li key={choice.id}>
            <button type="button" className="template-choice" disabled={busy !== null || !online} aria-busy={busy === choice.id} onClick={() => choose(choice.id)}>
              <strong>{choice.name}</strong>
              <span>{busy === choice.id ? "Making a copy…" : choice.description}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="visually-hidden" role="status">
        {busy === null ? "" : `Making a copy of ${name(busy)}…`}
      </p>
      {online ? null : (
        <p className="hint" role="note">
          Templates need a connection to the server. A blank page works offline.
        </p>
      )}
      {problem === null ? null : (
        <p className="warn" role="alert">
          {name(problem.template)} wasn't copied. {problem.message}{" "}
          {online ? (
            <button type="button" className="link" onClick={() => choose(problem.template)}>
              Try again
            </button>
          ) : null}
        </p>
      )}
      {onClose === undefined ? null : (
        <div className="actions">
          <button type="button" onClick={onClose} disabled={busy !== null}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
