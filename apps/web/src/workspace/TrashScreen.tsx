import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { TrashedPage } from "../rows/queries.ts";
import { Icon } from "../ui/Icon.tsx";
import { DeletePage, EmptyTrash, goneWords, type DeletingApi } from "./DeleteForGood.tsx";
import { useOnline } from "./online.ts";
import { insideWords, type TrashLine } from "./trashLines.ts";
import { pageTitle } from "./tree.ts";

export type TrashScreenProps = {
  /** Null until the device's rows have been read. */
  lines: readonly TrashLine[] | null;
  canRestore: (page: TrashedPage) => boolean;
  /** Resolves true once the page is out of the trash on this device. */
  restore: (id: string) => Promise<boolean>;
  /** Whether the reader may delete it for good: owners and admins, and anyone their own Private pages. */
  canDelete: (page: TrashedPage) => boolean;
  deleting: DeletingApi;
  /** Told while a question covers the screen, as a phone's does the bar over it. */
  onAsking?: (on: boolean) => void;
  /** They're gone on the server, so their lines go now. */
  onDeleted: (ids: readonly string[]) => void;
  hrefOf: (id: string) => string;
  openPage: (id: string) => void;
};

const day = (at: string | null) => {
  const date = new Date(at ?? "");
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(undefined, { dateStyle: "medium" });
};

type Said = { what: "back" | "deleted" | "gone"; id: string; title: string } | { what: "emptied"; n: number; gone: number };
type Asking = { page: TrashedPage; at: number } | { all: "workspace" | "private" };

/** The trash (decision 0131): what is in it, latest first, each to be put back where it was, or deleted for good (0164). */
export function TrashScreen({ lines, canRestore, restore, canDelete, deleting, onAsking, onDeleted, hrefOf, openPage }: TrashScreenProps) {
  const [said, setSaid] = useState<Said | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const online = useOnline();
  const heading = useRef<HTMLHeadingElement>(null);
  const screen = useRef<HTMLElement>(null);
  // Where in the list the page that went was, until its line has gone and the keyboard with it.
  const leaving = useRef<{ id: string; at: number } | null>(null);
  const busy = useRef(false);
  const back = said?.what === "back" ? said : null;
  // Whether the page restored last has left the list, and come into it again: refused by the server, or trashed anew.
  const left = useRef(false);
  const again = back !== null && left.current && lines?.some((l) => l.page.id === back.id) === true;
  useEffect(() => {
    if (back !== null && lines !== null && !lines.some((l) => l.page.id === back.id)) left.current = true;
  }, [lines, back]);
  useEffect(() => {
    const from = leaving.current;
    if (from === null || lines === null || lines.some((l) => l.page.id === from.id)) return;
    leaving.current = null;
    // Unless the reader has gone on to something else.
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const buttons = [...(screen.current?.querySelectorAll<HTMLElement>("li") ?? [])].slice(from.at).map((li) => li.querySelector<HTMLElement>("button:not(:disabled)"));
    (buttons.find((b) => b !== null) ?? heading.current)?.focus();
  }, [lines]);
  const covered = asking !== null;
  const telling = useRef(onAsking);
  telling.current = onAsking;
  useEffect(() => {
    if (!covered) return;
    telling.current?.(true);
    return () => {
      telling.current?.(false);
      // What opened it may have gone, with nothing next to take the keyboard.
      if (leaving.current === null && (document.activeElement === null || document.activeElement === document.body)) heading.current?.focus();
    };
  }, [covered]);
  const putBack = async (page: TrashedPage, at: number) => {
    // A second press would be a second change, which the server refuses.
    if (busy.current) return;
    busy.current = true;
    leaving.current = { id: page.id, at };
    const done = await restore(page.id).finally(() => (busy.current = false));
    if (done) {
      left.current = false;
      setSaid({ what: "back", id: page.id, title: pageTitle(page) });
    } else leaving.current = null;
  };
  const open = (id: string) => (e: MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openPage(id);
  };
  const shared = lines?.filter((l) => !l.page.private) ?? [];
  const mine = lines?.filter((l) => l.page.private) ?? [];
  const list = (name: string, some: readonly TrashLine[], from: number) => (
    <ul aria-label={name}>
      {some.map(({ page, where }, i) => {
        const at = from + i;
        const went = day(page.trashedAt);
        const inside = insideWords(page.inside);
        return (
          <li key={page.id}>
            <span className="icon" aria-hidden="true">
              {page.icon ?? <Icon name={page.kind === "database" ? "table" : "page"} />}
            </span>
            <span className="what">
              <strong id={`trashed-${page.id}`}>{pageTitle(page)}</strong>
              <span className="facts">
                {where === null ? null : <span>In {where}</span>}
                {inside === null ? null : <span>With {inside} inside</span>}
                {went === null ? null : <span>Moved here {went}</span>}
              </span>
            </span>
            <span className="does">
              {canRestore(page) ? (
                <button type="button" className="secondary" id={`restore-${page.id}`} aria-labelledby={`restore-${page.id} trashed-${page.id}`} onClick={() => void putBack(page, at)}>
                  Restore
                </button>
              ) : (
                <span className="tag">View only</span>
              )}
              {canDelete(page) ? (
                <button type="button" className="risky" id={`delete-${page.id}`} aria-labelledby={`delete-${page.id} trashed-${page.id}`} disabled={!online} onClick={() => setAsking({ page, at })}>
                  Delete for good
                </button>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
  const mayDelete = lines?.some((l) => canDelete(l.page)) === true;
  return (
    <section ref={screen} className="members trash" aria-labelledby="trash-heading">
      <h1 id="trash-heading" ref={heading} tabIndex={-1}>
        Trash
      </h1>
      <p role="status">
        {said === null ? null : said.what === "emptied" ? (
          `${said.n === 0 ? "Nothing was deleted." : said.n === 1 ? "1 item was deleted for good." : `${said.n.toLocaleString("en-US")} items were deleted for good.`}${goneWords(said.gone)}`
        ) : said.what === "gone" ? (
          <>“{said.title}” had already gone, or you can no longer open it.</>
        ) : said.what === "deleted" ? (
          <>“{said.title}” was deleted for good.</>
        ) : again ? (
          <>“{said.title}” is in the trash again. If it couldn't be restored, the page list says why.</>
        ) : (
          <>
            “{said.title}” is back.{" "}
            <a href={hrefOf(said.id)} onClick={open(said.id)}>
              Open it
            </a>
          </>
        )}
      </p>
      {mayDelete && !online ? <p className="hint">You're offline. Deleting for good needs a connection.</p> : null}
      {lines === null ? (
        <p className="hint">Loading…</p>
      ) : lines.length === 0 ? (
        <p className="empty">The trash is empty.</p>
      ) : (
        <div inert={covered}>
          {shared.length === 0 ? null : (
            <>
              {list("Pages in the trash", shared, 0)}
              {shared.some((l) => canDelete(l.page)) ? (
                <button type="button" className="risky" disabled={!online} onClick={() => setAsking({ all: "workspace" })}>
                  Empty trash…
                </button>
              ) : null}
            </>
          )}
          {mine.length === 0 ? null : (
            <>
              <h2>Private</h2>
              <p className="hint">Only you can see these.</p>
              {list("Private pages in the trash", mine, shared.length)}
              <button type="button" className="risky" disabled={!online} onClick={() => setAsking({ all: "private" })}>
                Empty Private trash…
              </button>
            </>
          )}
        </div>
      )}
      {asking === null ? null : "all" in asking ? (
        // Each question is its own: what one trash or page was counted to hold is never asked of another.
        <EmptyTrash
          key={asking.all}
          section={asking.all}
          api={deleting}
          onClose={() => {
            setAsking(null);
            // What opened it may have gone with the last line.
            leaving.current = null;
          }}
          onDeleted={(id) => onDeleted([id])}
          onEmptied={(n, gone) => {
            setAsking(null);
            setSaid({ what: "emptied", n, gone });
            heading.current?.focus();
          }}
        />
      ) : (
        <DeletePage
          key={asking.page.id}
          page={{ id: asking.page.id, title: pageTitle(asking.page) }}
          api={deleting}
          onClose={() => setAsking(null)}
          onDeleted={(here) => {
            leaving.current = { id: asking.page.id, at: asking.at };
            setAsking(null);
            setSaid({ what: here ? "deleted" : "gone", id: asking.page.id, title: pageTitle(asking.page) });
            onDeleted([asking.page.id]);
          }}
        />
      )}
    </section>
  );
}
