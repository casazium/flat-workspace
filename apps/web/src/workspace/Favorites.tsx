import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Favorite } from "../rows/favorites.ts";
import { pageTitle } from "./tree.ts";
import { Icon } from "../ui/Icon.tsx";

/**
 * The reader's favorites, at the top of the sidebar (M1b PR 1). They open with a click, like every page; Edit shows the
 * buttons that move one up or down or take it off, which work by mouse, touch and keyboard alike.
 */
export type FavoritesProps = {
  favorites: readonly Favorite[];
  selected: string | null;
  hrefOf: (id: string) => string;
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
  /** One place up (-1) or down (1). */
  onMove: (id: string, by: -1 | 1) => void;
};

/** How long after a press its change may still be drawn. Later ones are someone else's, and move nothing here. */
const DRAWN_MS = 3_000;
/** What was pressed, until its change has been drawn: `at` is where the favorite was when last looked at. */
type Pressed = { id: string; at: number; what: "up" | "down" | "off"; until: number };

export function Favorites({ favorites, selected, hrefOf, onOpen, onRemove, onMove }: FavoritesProps) {
  const [editing, setEditing] = useState(false);
  const [said, setSaid] = useState("");
  const list = useRef<HTMLUListElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const pressed = useRef<Pressed | null>(null);
  const empty = favorites.length === 0;
  // A change is drawn some time after its press, and can take the keyboard's place with it: the row moves, or goes. This
  // puts it back. The list is also drawn again for changes that are none of its own, so it waits for the row to move.
  useEffect(() => {
    const p = pressed.current;
    if (p === null) return;
    if (Date.now() > p.until) return void (pressed.current = null);
    const at = favorites.findIndex((f) => f.id === p.id);
    if (at === p.at || (p.what === "off") !== (at === -1)) return;
    const title = at === -1 ? "" : pageTitle(favorites[at]!);
    // Kept after a move, since a second press may not have been drawn yet.
    pressed.current = at === -1 ? null : { ...p, at };
    if (at !== -1) setSaid(`${title}: ${at + 1} of ${favorites.length}`);
    // Only when it is still here or lost, never from wherever the person has gone on to.
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body && list.current?.contains(focused) !== true) return;
    const row = list.current?.children[at === -1 ? Math.min(p.at, favorites.length - 1) : at];
    const pick = (...whats: string[]) => whats.map((what) => row?.querySelector<HTMLElement>(`button.${what}:not(:disabled)`)).find((b) => b !== null && b !== undefined);
    (pick(p.what, p.what === "up" ? "down" : "up", "off") ?? status.current)?.focus();
  }, [favorites]);
  // The next star starts the list afresh, before it is drawn: what was said about the last one is never seen again.
  useLayoutEffect(() => {
    if (empty) setEditing(false);
    else setSaid("");
  }, [empty]);
  const press = (index: number, what: Pressed["what"]) => {
    const { id } = favorites[index]!;
    pressed.current = { id, at: index, what, until: Date.now() + DRAWN_MS };
    if (what !== "off") return onMove(id, what === "up" ? -1 : 1);
    setSaid(`${pageTitle(favorites[index]!)} removed from Favorites`);
    onRemove(id);
  };
  const live = (
    <p className="visually-hidden" role="status" ref={status} tabIndex={-1}>
      {said}
    </p>
  );
  // After the last one goes, what was said about it stays, and so does the keyboard.
  if (empty) return said === "" ? null : live;
  return (
    <section className="favorites" aria-label="Favorites">
      <h2>
        Favorites
        <button type="button" className="link" aria-label={editing ? "Done editing favorites" : "Edit favorites"} onClick={() => setEditing(!editing)}>
          {editing ? "Done" : "Edit"}
        </button>
      </h2>
      <ul ref={list}>
        {favorites.map((f, i) => (
          <li key={f.id}>
            <span className="row">
              <a
                href={hrefOf(f.id)}
                aria-current={f.id === selected ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  onOpen(f.id);
                }}
              >
                {f.icon === null ? (
                  f.kind === "database" ? (
                    <span className="icon" aria-hidden="true">
                      <Icon name="table" />
                    </span>
                  ) : null
                ) : (
                  <span className="icon">{f.icon}</span>
                )}
                {pageTitle(f)}
              </a>
              {editing ? (
                <span className="edit">
                  <button type="button" className="up" aria-label={`Move ${pageTitle(f)} up`} disabled={i === 0} onClick={() => press(i, "up")}>
                    <Icon name="up" />
                  </button>
                  <button type="button" className="down" aria-label={`Move ${pageTitle(f)} down`} disabled={i === favorites.length - 1} onClick={() => press(i, "down")}>
                    <Icon name="down" />
                  </button>
                  <button
                    type="button"
                    className="off"
                    aria-label={`Remove ${pageTitle(f)} from Favorites`}
                    onClick={() => press(i, "off")}
                  >
                    <Icon name="close" />
                  </button>
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      {live}
    </section>
  );
}
