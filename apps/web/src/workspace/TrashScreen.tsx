import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { TrashedPage } from "../rows/queries.ts";
import { Icon } from "../ui/Icon.tsx";
import type { TrashLine } from "./trashLines.ts";
import { pageTitle } from "./tree.ts";

export type TrashScreenProps = {
  /** Null until the device's rows have been read. */
  lines: readonly TrashLine[] | null;
  canRestore: (page: TrashedPage) => boolean;
  /** Resolves true once the page is out of the trash on this device. */
  restore: (id: string) => Promise<boolean>;
  hrefOf: (id: string) => string;
  openPage: (id: string) => void;
};

const day = (at: string | null) => {
  const date = new Date(at ?? "");
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString(undefined, { dateStyle: "medium" });
};

/** The trash (decision 0131): what is in it, latest first, each to be put back where it was. */
export function TrashScreen({ lines, canRestore, restore, hrefOf, openPage }: TrashScreenProps) {
  const [back, setBack] = useState<{ id: string; title: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // Where in the list the page restored was, until its line has gone and the keyboard with it.
  const leaving = useRef<{ id: string; at: number } | null>(null);
  const busy = useRef(false);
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
    const buttons = [...(list.current?.querySelectorAll<HTMLElement>("li") ?? [])].slice(from.at).map((li) => li.querySelector<HTMLElement>("button"));
    (buttons.find((b) => b !== null) ?? heading.current)?.focus();
  }, [lines]);
  const putBack = async (page: TrashedPage, at: number) => {
    // A second press would be a second change, which the server refuses.
    if (busy.current) return;
    busy.current = true;
    leaving.current = { id: page.id, at };
    const done = await restore(page.id).finally(() => (busy.current = false));
    if (done) {
      left.current = false;
      setBack({ id: page.id, title: pageTitle(page) });
    } else leaving.current = null;
  };
  const open = (id: string) => (e: MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openPage(id);
  };
  return (
    <section className="members trash" aria-labelledby="trash-heading">
      <h1 id="trash-heading" ref={heading} tabIndex={-1}>
        Trash
      </h1>
      <p role="status">
        {back === null ? null : again ? (
          <>“{back.title}” is in the trash again. If it couldn't be restored, the page list says why.</>
        ) : (
          <>
            “{back.title}” is back.{" "}
            <a href={hrefOf(back.id)} onClick={open(back.id)}>
              Open it
            </a>
          </>
        )}
      </p>
      {lines === null ? (
        <p className="hint">Loading…</p>
      ) : lines.length === 0 ? (
        <p className="empty">The trash is empty.</p>
      ) : (
        <ul ref={list} aria-label="Pages in the trash">
          {lines.map(({ page, where }, at) => {
            const kind = page.kind === "database" ? "row" : "page";
            const went = day(page.trashedAt);
            const title = pageTitle(page);
            return (
              <li key={page.id}>
                <span className="icon" aria-hidden="true">
                  {page.icon ?? <Icon name={page.kind === "database" ? "table" : "page"} />}
                </span>
                <span className="what">
                  <strong id={`trashed-${page.id}`}>{title}</strong>
                  <span className="facts">
                    {page.private ? <span>Private</span> : null}
                    {where === null ? null : <span>In {where}</span>}
                    {page.inside === 0 ? null : <span>With {page.inside === 1 ? `1 ${kind}` : `${page.inside} ${kind}s`} inside</span>}
                    {went === null ? null : <span>Moved here {went}</span>}
                  </span>
                </span>
                {canRestore(page) ? (
                  <button type="button" className="secondary" id={`restore-${page.id}`} aria-labelledby={`restore-${page.id} trashed-${page.id}`} onClick={() => void putBack(page, at)}>
                    Restore
                  </button>
                ) : (
                  <span className="tag">View only</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
